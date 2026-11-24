// A PO's delivery address as a short place name (2026-11-24): Blinkit, Hyperpure, Instamart and Firstclub each ship to
// several warehouses and dark stores, and the floor knows them by area ("Hoskote", "Hulimavu"), not by survey number.
// Matched on words in the address as the client prints it, first rule wins. An address no rule knows gets no short
// name — add a rule here when a new one turns up (the pop-up then shows its pincode until it has one).
const PLACES: { match: RegExp; name: string }[] = [
  // Blinkit
  { match: /sumadhura logistics park/i, name: 'Hoskote (Sumadhura)' },
  { match: /lalgadi malakpet|shameerpet/i, name: 'Shameerpet' },
  // Hyperpure — Bangalore
  { match: /egipura|ejipura|egpura/i, name: 'Ejipura' },
  { match: /jayanagar/i, name: 'Jayanagar' },
  { match: /hoodi/i, name: 'Hoodi' },
  { match: /doddakallasandra/i, name: 'Doddakallasandra' },
  { match: /chokkanahalli|jakkur/i, name: 'Jakkur' },
  { match: /yellukunte/i, name: 'Begur (Yellukunte)' },
  { match: /kuvempu nag/i, name: 'BTM 2nd Stage' },
  { match: /kathriguppe/i, name: 'Kathriguppe' },
  { match: /hulimavu/i, name: 'Hulimavu' },
  { match: /devarabisan/i, name: 'Devarabisanahalli' },
  // Hyperpure — Hyderabad
  { match: /raidurg|dargah hussain/i, name: 'Raidurg' },
  { match: /huda layout/i, name: 'Nallagandla (HUDA Layout)' },
  { match: /nallagandla/i, name: 'Nallagandla' },
  { match: /kokapet/i, name: 'Kokapet' },
  // Swiggy Instamart (Moksh)
  { match: /\bIM4\b/, name: 'Instamart IM4 Hoskote' },
  { match: /\bIM1\b/, name: 'Instamart IM1 Hoskote' },
  { match: /obalapura/i, name: 'Obalapura (Hoskote)' },
  { match: /devangondhi/i, name: 'Devangondhi (Hoskote)' },
  { match: /konankunte|phoenix citadel/i, name: 'Konanakunte' },
  // Firstclub
  { match: /devalapura/i, name: 'Hoskote (Devalapura)' },
  { match: /yamjal|thumkunta/i, name: 'Yamjal' },
  // Others
  { match: /kistapur/i, name: 'Medchal (Kistapur)' },
  { match: /chinnambedu/i, name: 'Ponneri (Chinnambedu)' },
  { match: /kannigaipair/i, name: 'Kannigaipair' },
]

/** The short place name for a delivery address, or null when no rule knows it. */
export function deliveryPlace(address: string | null | undefined): string | null {
  const a = String(address ?? '').replace(/\s+/g, ' ')
  if (!a.trim()) return null
  return PLACES.find(p => p.match.test(a))?.name ?? null
}

/** The address's pincode (its last 6-digit number), for one no rule knows yet. */
export function deliveryPin(address: string | null | undefined): string | null {
  const all = String(address ?? '').match(/\b\d{3}\s?\d{3}\b/g)
  return all ? all[all.length - 1].replace(/\s/, '') : null
}
