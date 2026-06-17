// Preflight: is the Anthropic (Claude) API key configured and working?
//
// A later feature — PO ingestion (SP-D) — will call Claude to parse purchase-order PDFs.
// That code needs ANTHROPIC_API_KEY in backend/.env. This check probes the credential the
// same way check-adc.ts probes Google ADC: it makes ONE tiny, cheap API call so you find
// out the key works BEFORE wiring up the real feature, not mid-way through.
//
// Run it yourself AFTER adding your key:  npm run check:anthropic
//
// Exit 0 = key valid, Claude reachable.  Exit 1 = missing key or call failed.
import dotenv from 'dotenv'
dotenv.config()
import Anthropic from '@anthropic-ai/sdk'

const TIMEOUT_MS = 15000

function failMissing(): never {
  console.error('✗ ANTHROPIC_API_KEY is not set — Claude PO parsing (SP-D) will not work.')
  console.error('')
  console.error('  Fix:')
  console.error('   1. Create a key at https://console.anthropic.com → Settings → API Keys → Create Key')
  console.error('      (requires an Anthropic account with billing/credits; key looks like sk-ant-...)')
  console.error('   2. Add it to backend/.env:   ANTHROPIC_API_KEY=sk-ant-...')
  console.error('   3. Re-run:                    npm run check:anthropic')
  console.error('')
  process.exit(1)
}

function failCall(reason: string, detail?: string): never {
  console.error('✗ Claude API call FAILED — key may be invalid, out of credits, or unreachable.')
  console.error(`  Reason: ${reason}`)
  if (detail) console.error(`  Detail: ${detail.slice(0, 300)}`)
  console.error('')
  console.error('  Check: key value in backend/.env, account billing/credits, network access.')
  console.error('')
  process.exit(1)
}

async function main() {
  const apiKey = process.env.ANTHROPIC_API_KEY
  if (!apiKey) failMissing()

  const client = new Anthropic({ apiKey })

  const timeout = new Promise<never>((_, reject) =>
    setTimeout(() => reject(new Error(`timeout after ${TIMEOUT_MS}ms`)), TIMEOUT_MS),
  )

  let response
  try {
    response = await Promise.race([
      client.messages.create({
        model: 'claude-haiku-4-5', // cheapest model — this is just a connectivity probe
        max_tokens: 8,
        messages: [{ role: 'user', content: 'Reply with OK' }],
      }),
      timeout,
    ])
  } catch (e: any) {
    failCall(String(e?.message ?? e), e?.error ? JSON.stringify(e.error) : undefined)
  }

  const text = response.content
    .filter((b): b is Anthropic.TextBlock => b.type === 'text')
    .map((b) => b.text)
    .join('')
    .trim()

  console.log(`✓ ANTHROPIC_API_KEY OK — Claude reachable (model ${response.model}, replied: ${JSON.stringify(text)}).`)
  process.exit(0)
}

main()
