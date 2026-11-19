// Channel groups (Tahsin 2026-11-18/19): one per channel group and city. Blinkit, Hyperpure and Zomato are one group
// (Zomato owns them); the city is the GSTIN's state (29 Karnataka = Bangalore, 36 Telangana = Hyderabad, …), so
// FirstClub Bangalore and FirstClub Hyderabad are separate. Used by the PO aggregator's rows and the Channel filters.
// Keep in step with backend services/plannerDispatch.ts channelGroupOf.
const GROUP_OF: [RegExp, string][] = [[/^(blinkit|hyperpure|zomato)/i, 'Zomato · Blinkit, Hyperpure']]
const CITY_OF: Record<string, string> = { '29': 'Bangalore', '36': 'Hyderabad', '33': 'Chennai', '27': 'Mumbai', '07': 'Delhi' }
export const CITY_WORDS = /\s+(bangalore|bengaluru|hyderabad|chennai|mumbai|delhi)$/i
export const groupOf = (brand: string) => GROUP_OF.find(([re]) => re.test(brand))?.[1] ?? brand.replace(CITY_WORDS, '')
export const cityOf = (gstin: string | undefined | null) => (gstin ? CITY_OF[gstin.slice(0, 2)] ?? `State ${gstin.slice(0, 2)}` : '')
export const channelGroupOf = (p: { brand: string; clientGstin?: string | null }) => { const c = cityOf(p.clientGstin); return c ? `${groupOf(p.brand)} — ${c}` : groupOf(p.brand) }
