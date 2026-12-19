// Sends the joke of the day as a web push notification to every stored subscription.
// Run by .github/workflows/daily-notification.yml (or locally: `pnpm notify`, add DRY_RUN=1 to skip sending).

import webpush from 'web-push'
import { createClient } from '@supabase/supabase-js'

const TIME_ZONE = 'Asia/Taipei'
const JOKE_COUNT = 68
const CONCURRENCY = 20
const MAX_BODY_LENGTH = 300

function requireEnv(name) {
  const value = process.env[name]
  if (!value) {
    throw new Error(`Missing required environment variable: ${name}`)
  }
  return value
}

// Mirrors utils/getHashIndex.ts, but pinned to the Taipei date so the result
// does not depend on the runner's time zone (GitHub runners use UTC).
function getJokeIndexOfTheDay(now = new Date()) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', {
      timeZone: TIME_ZONE,
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
    })
      .formatToParts(now)
      .map(({ type, value }) => [type, value])
  )
  const dateString = `${parts.year}-${parts.month}-${parts.day}`

  let hash = 0
  for (let i = 0; i < dateString.length; ++i) {
    hash = (hash << 5) - hash + dateString.charCodeAt(i)
    hash = hash | 0
  }
  return Math.abs(hash % JOKE_COUNT) + 1
}

function truncate(text, maxLength) {
  const chars = Array.from(text)
  return chars.length > maxLength ? `${chars.slice(0, maxLength - 1).join('')}…` : text
}

async function main() {
  const dryRun = process.env.DRY_RUN === '1' || process.env.DRY_RUN === 'true'

  const supabase = createClient(
    requireEnv('NEXT_PUBLIC_SUPABASE_URL'),
    requireEnv('SUPABASE_SERVICE_ROLE_KEY'),
    { auth: { persistSession: false, autoRefreshToken: false } }
  )

  webpush.setVapidDetails(
    process.env.VAPID_SUBJECT || 'https://daily-joke.vercel.app',
    requireEnv('NEXT_PUBLIC_VAPID_PUBLIC_KEY'),
    requireEnv('VAPID_PRIVATE_KEY')
  )

  const jokeId = getJokeIndexOfTheDay()
  const { data: joke, error: jokeError } = await supabase
    .from('jokes')
    .select('id, text')
    .eq('id', jokeId)
    .single()
  if (jokeError || !joke) {
    throw new Error(`Failed to load joke ${jokeId}: ${jokeError?.message ?? 'not found'}`)
  }

  const { data: subscriptions, error: subError } = await supabase
    .from('push_subscriptions')
    .select('endpoint, p256dh, auth')
  if (subError) {
    throw new Error(`Failed to load push subscriptions: ${subError.message}`)
  }

  const payload = JSON.stringify({
    title: '每日笑話 😄',
    body: truncate(joke.text, MAX_BODY_LENGTH),
    icon: '/large_icon.jpeg',
  })

  console.log(`Joke of the day: #${joke.id}; subscriptions: ${subscriptions.length}`)
  if (dryRun) {
    console.log('DRY_RUN is set, nothing was sent.')
    return
  }

  let sent = 0
  let failed = 0
  const expiredEndpoints = []

  for (let i = 0; i < subscriptions.length; i += CONCURRENCY) {
    const batch = subscriptions.slice(i, i + CONCURRENCY)
    await Promise.all(
      batch.map(async ({ endpoint, p256dh, auth }) => {
        try {
          await webpush.sendNotification({ endpoint, keys: { p256dh, auth } }, payload, {
            TTL: 60 * 60 * 12,
          })
          ++sent
        } catch (error) {
          // 404/410: the browser dropped this subscription, so it will never work again.
          if (error?.statusCode === 404 || error?.statusCode === 410) {
            expiredEndpoints.push(endpoint)
          } else {
            ++failed
            console.error(
              `Push failed (${error?.statusCode ?? 'no status'}) for ${new URL(endpoint).host}: ${error?.message}`
            )
          }
        }
      })
    )
  }

  if (expiredEndpoints.length > 0) {
    const { error } = await supabase
      .from('push_subscriptions')
      .delete()
      .in('endpoint', expiredEndpoints)
    if (error) {
      console.error(`Failed to remove expired subscriptions: ${error.message}`)
    }
  }

  console.log(`Sent: ${sent}, failed: ${failed}, expired and removed: ${expiredEndpoints.length}`)
  if (failed > 0 && sent === 0) {
    throw new Error('Every push delivery failed')
  }
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
