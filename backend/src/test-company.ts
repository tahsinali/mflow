import { test } from 'vitest'
import assert from 'assert'
import { parseLogoDataUrl, pickCompanyFields } from './services/companyProfile'

// A 1x1 transparent PNG, base64 (small, valid type).
const PNG_1PX = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII='

test('company-profile: parseLogoDataUrl and pickCompanyFields', () => {
  // parseLogoDataUrl: accepts png/jpeg data URLs, rejects bad format / wrong type / oversize.
  const okPng = parseLogoDataUrl(`data:image/png;base64,${PNG_1PX}`)
  assert.equal(okPng.ok, true)
  if (okPng.ok) { assert.equal(okPng.logo.contentType, 'image/png'); assert.equal(okPng.logo.data, PNG_1PX) }

  const okJpeg = parseLogoDataUrl(`data:image/jpeg;base64,${PNG_1PX}`)
  assert.equal(okJpeg.ok, true)

  const notDataUrl = parseLogoDataUrl('not-a-data-url')
  assert.deepEqual(notDataUrl, { ok: false, error: 'logo_format' })

  const wrongType = parseLogoDataUrl('data:image/gif;base64,AAAA')
  assert.deepEqual(wrongType, { ok: false, error: 'logo_type' })

  // Oversize: a base64 string decoding to > 500KB must be rejected.
  const big = 'A'.repeat(800 * 1024)   // ~600KB decoded
  const tooLarge = parseLogoDataUrl(`data:image/png;base64,${big}`)
  assert.deepEqual(tooLarge, { ok: false, error: 'logo_too_large' })

  // pickCompanyFields: only allowlisted keys pass; shippingSameAsBilling is coerced to boolean.
  const picked = pickCompanyFields({
    legalName: 'Rainier Foods', gstin: '29AANCR7941R1Z5', shippingSameAsBilling: 'yes',
    hacker: 'drop tables', logo: { data: 'x' },
  })
  assert.equal(picked.legalName, 'Rainier Foods')
  assert.equal(picked.gstin, '29AANCR7941R1Z5')
  assert.equal(picked.shippingSameAsBilling, true)
  assert.equal('hacker' in picked, false)
  assert.equal('logo' in picked, false)
})
