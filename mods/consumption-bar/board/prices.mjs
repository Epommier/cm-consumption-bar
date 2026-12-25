// List prices in USD per million tokens, from Anthropic's pricing page on 2026-12-25.
const price = (input, output, cacheRead, multipliers) => ({ input, output, cacheRead, ...multipliers })
const WEB_SEARCH = 0.01 // each

export const PRICES = {
  'claude-fable-5-2': price(8, 40, 0.2, { fast: 2 }),
  'claude-mythos-5-2': price(8, 40, 0.2, { fast: 2 }),
  'claude-fable-5-1': price(10, 50, 0.25),
  'claude-mythos-5-1': price(10, 50, 0.25),
  'claude-fable-5': price(10, 50, 1),
  'claude-mythos-5': price(10, 50, 1),
  'claude-opus-5-6': price(4, 20, 0.2, { fast: 2 }),
  'claude-opus-5-5': price(4, 20, 0.2, { fast: 2 }),
  'claude-opus-5': price(5, 25, 0.5, { fast: 2 }),
  'claude-opus-4-8': price(5, 25, 0.5),
  'claude-opus-4-7': price(5, 25, 0.5),
  'claude-opus-4-6': price(5, 25, 0.5),
  'claude-opus-4-5': price(5, 25, 0.5),
  'claude-opus-4-1': price(15, 75, 1.5),
  'claude-opus-4': price(15, 75, 1.5),
  'claude-sonnet-5-6': price(2, 10, 0.1),
  'claude-sonnet-5-5': price(2, 10, 0.1),
  'claude-sonnet-5': price(2, 10, 0.2),
  'claude-sonnet-4-6': price(3, 15, 0.3),
  'claude-sonnet-4-5': price(3, 15, 0.3),
  'claude-sonnet-4': price(3, 15, 0.3),
  'claude-haiku-5-5': price(0.1, 0.5, 0.01, { longPrompt: 5 }),
  'claude-haiku-4-5': price(1, 5, 0.1),
}

// The same model has other names elsewhere: `us.anthropic.claude-opus-4-6-v1` or a profile ARN on Amazon Bedrock,
// `claude-sonnet-4-5@20250929` on Google Cloud, and `[1m]` at the end for the long context window.
const priceId = model => String(model)
  .replace(/^(?:arn:aws[^/]*\/)?(?:[a-z]+(?:-[a-z]+)*\.)?anthropic\.(?=claude-)/, '')
  .replace(/(?:[-@]\d{8})?(?:-v\d+(?::\d+)?)?(?:\[1m\])?$/, '')

// The cost in USD of one usage row of the saved history, or null when it can't be known.
export function costOf(row, prices) {
  const id = priceId(row.model)
  if (!Object.hasOwn(prices, id)) return null
  const { input, output, cacheRead, fast, longPrompt = 1 } = prices[id]
  const speed = !row.speed || row.speed === 'standard' ? 1 : row.speed === 'fast' ? fast : undefined
  if (!speed) return null
  const tokens = row.input * input + row.output * output + row.cacheRead * cacheRead
    + row.cacheWrite5m * input * 1.25 + row.cacheWrite1h * input * 2
  return tokens * speed * (row.longPrompt ? longPrompt : 1) / 1e6 + row.webSearches * WEB_SEARCH
}
