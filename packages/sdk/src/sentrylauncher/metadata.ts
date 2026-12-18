import type { Address } from "viem"
import {
  httpsImage,
  type LaunchMetadataFields,
  link,
  MAX_LINK,
  object,
  textField,
  URI_SCHEME,
} from "../metadata"

const ADDRESS = /^0x[0-9a-fA-F]{40}$/
// Control, format (bidi overrides) and whitespace characters, which no URL holds as written.
const UNPRINTABLE = /[\p{Cc}\p{Cf}\s]/u
const HANDLE = /^@([A-Za-z0-9_]{1,30})$/
const DOMAIN = /^[a-z0-9-]+(\.[a-z0-9-]+)+([/?#]|$)/i

const printable = (v: unknown): string | null => {
  const s = textField(v, MAX_LINK, false)
  return typeof v === "string" && s === v && !UNPRINTABLE.test(s) ? s : null
}

/** An `https:` link: one written in full, a domain without a scheme, or, with `handles`, an `@name`. */
function socialLink(v: unknown, handles: string | null): string | null {
  const s = link(printable(v))
  if (s === null) return null
  const handle = handles === null ? null : HANDLE.exec(s)
  if (handle) return `${handles}${handle[1]}`
  if (!URI_SCHEME.test(s) && !DOMAIN.test(s)) return null
  const url = URI_SCHEME.test(s) ? s : `https://${s}`
  try {
    const u = new URL(url)
    return u.username === "" && u.password === "" && url.length <= MAX_LINK ? url : null
  } catch {
    return null
  }
}

/** One token object of Sentry's token API: its address, logo and links. Null when it names no address. */
export function parseSentrylauncherToken(
  json: unknown,
): { address: Address; fields: LaunchMetadataFields } | null {
  const token = object(json)
  const address = token?.address
  if (typeof address !== "string" || !ADDRESS.test(address)) return null
  const logo = printable(token?.logoUrl)
  const socials = object(token?.socials)
  return {
    address: address.toLowerCase() as Address,
    fields: {
      description: null,
      imageUrl: logo === null ? null : httpsImage(logo),
      links: {
        telegram: socialLink(socials?.telegram, "https://t.me/"),
        twitter: socialLink(socials?.twitter, "https://x.com/"),
        website: socialLink(socials?.website, null),
      },
    },
  }
}
