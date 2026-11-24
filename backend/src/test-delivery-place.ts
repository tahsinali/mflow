import { test, expect } from 'vitest'
import { deliveryPlace, deliveryPin } from './services/deliveryPlace'

test('addresses read off client POs get their short place name', () => {
  expect(deliveryPlace('Survey Nos. 42/1, 42/3, Block C, Sumadhura Logistics Park, Doddenahalli Village, Nandagudi Hobli, Hoskote Taluk, Bengaluru, Karnataka, 562114')).toBe('Hoskote (Sumadhura)')
  expect(deliveryPlace('Zomato Hyperpure Private Limited AVS Compound, 80 Feet Road, EGPURA, Bangalore-560047')).toBe('Ejipura')
  expect(deliveryPlace('N0 10, Ground floor, Maruthi arcade, Krishna layout,Hulimavu Begur road, HulimavuBangalore 560076')).toBe('Hulimavu')
  // Two Nallagandla stores: the HUDA Layout one is told apart before the plain village one.
  expect(deliveryPlace('Zomato Hyperpure Private Limited LAKSHMI ENCLAVE, MIG-811, HUDA Layout, Nallagandla, Hyderabad, Telangana 502034, India')).toBe('Nallagandla (HUDA Layout)')
  expect(deliveryPlace('Ground Floor, Plot no. 767, Nallagandla Village, Serilingampally Mandal, Telangana – 500019')).toBe('Nallagandla')
  // Instamart's Hoskote warehouses share a pincode: the IM number tells them apart.
  expect(deliveryPlace('BLR IM4, Ground floor, warehouse no- 4 and 5, sy no-95/2 , Anugondahalli village, Hoskote, Karnataka, 562114')).toBe('Instamart IM4 Hoskote')
})

test('an address no rule knows has no short name, only its pincode', () => {
  expect(deliveryPlace('Plot 9, Some New Dark Store Road, Bengaluru 560099')).toBeNull()
  expect(deliveryPin('Plot 9, Some New Dark Store Road, Bengaluru 560099')).toBe('560099')
  expect(deliveryPin('Telangana State - 500 101')).toBe('500101')
  expect(deliveryPlace(null)).toBeNull()
})
