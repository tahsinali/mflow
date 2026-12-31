// What each sales channel is called and what its ₹ figure means. The meaning differs and has to be
// said wherever the number is shown: FirstClub reports the value it sold at, while Blinkit's report
// carries qty × MRP — what the packs were worth at full MRP, before any discount the shopper got.
export interface ChannelInfo { name: string; gmvNote: string; gmvPrompt: string }

const CHANNELS: Record<string, ChannelInfo> = {
  firstclub: {
    name: 'FirstClub',
    gmvNote: 'GMV is FirstClub’s retail value to the shopper, not the mill’s revenue.',
    gmvPrompt: "gmv is the CHANNEL'S RETAIL value to the shopper, NOT the mill's revenue.",
  },
  blinkit: {
    name: 'Blinkit',
    gmvNote: 'GMV is packs × MRP, before any Blinkit discount — not what shoppers paid, and not the mill’s revenue.',
    gmvPrompt: "gmv is units x MRP, before any discount: NOT what shoppers paid and NOT the mill's revenue. avgPrice figures are average MRPs.",
  },
}

export const channelInfo = (channel: string): ChannelInfo => CHANNELS[channel] ?? {
  name: channel,
  gmvNote: 'GMV is the channel’s own value, not the mill’s revenue.',
  gmvPrompt: "gmv is the channel's own value, NOT the mill's revenue.",
}
