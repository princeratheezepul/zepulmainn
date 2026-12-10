# zepul.com Domain Verification Issue on Vercel

**Date:** 4 Dec 2026
**Affected:** `zepul.com`, `www.zepul.com`
**Vercel project:** `2dszepulmainnsd` (team: Zepul's team)
**Status:** Verification resolved. One DNS record update pending (see [Remaining step](#remaining-step)).

---

## Summary

We tried to attach `zepul.com` and `www.zepul.com` to the Vercel project `2dszepulmainnsd`. Vercel refused with **"Verification Required — This domain is linked to another Vercel account"** and asked for TXT records at `_vercel.zepul.com`.

At first, adding records in Namecheap had no effect. The domain is *registered* at Namecheap, but its DNS has been hosted at **Cloudflare** since October 2024. Once we made the changes in Cloudflare, Vercel verified ownership and the domain moved to the new project.

---

## Symptoms

- Vercel → Project → Domains showed a red **Verification Required** badge on both `zepul.com` and `www.zepul.com`.
- Vercel asked for:
  - `TXT _vercel  vc-domain-verify=zepul.com,bfdf2626ffc26a1d5334`
  - `TXT _vercel  vc-domain-verify=www.zepul.com,c4aa1a330fbc18cfeb54`
  - `CNAME @ / www → 331daa0bb1189d9d.vercel-dns-017.com` (proxy disabled)
- Nothing changed after editing records in Namecheap.

---

## Root cause

There were two separate problems.

### 1. The domain was still claimed by another Vercel account

`www.zepul.com` pointed to `zepul-user-website-zepul-dev.vercel.app`, a project in a **different Vercel team** (`zepul-dev`). That team had verified `zepul.com`, `www.zepul.com` and `app.zepul.com` in the past, and its TXT records were still in DNS.

When a domain is already claimed by another Vercel account, Vercel requires a new TXT record to prove ownership before it moves the domain. The old project now returns **HTTP 402** (deployment disabled on that team).

### 2. DNS is hosted at Cloudflare, not Namecheap

| Item | Value |
|---|---|
| Registrar | Namecheap (registered 2016-03-06, expires 2028-03-06) |
| Nameservers | `elaine.ns.cloudflare.com`, `lennon.ns.cloudflare.com` |
| Nameservers last changed | 2024-10-09 |
| DNSSEC | Off |

Someone with Namecheap access delegated the domain to a Cloudflare account in Oct 2024. The current team didn't know about this. While a domain uses custom nameservers, the DNS records in Namecheap's **Advanced DNS** tab are ignored, so all record changes must be made in Cloudflare.

The .com registry itself confirms the delegation:

```bash
dig @a.gtld-servers.net zepul.com NS +norec
curl -s https://rdap.verisign.com/com/v1/domain/zepul.com
```

---

## Resolution

1. **Found where DNS is hosted.** Queried the .com registry and RDAP (above), which showed Cloudflare nameservers.
2. **Logged into the Cloudflare account** that hosts the `zepul.com` zone.
3. **Added the two verification TXT records** in Cloudflare → `zepul.com` → DNS → Records:

   | Type | Name | Content |
   |---|---|---|
   | TXT | `_vercel` | `vc-domain-verify=zepul.com,bfdf2626ffc26a1d5334` |
   | TXT | `_vercel` | `vc-domain-verify=www.zepul.com,c4aa1a330fbc18cfeb54` |

   The existing `_vercel` TXT records from the old account were left in place.
4. **Clicked Refresh in Vercel.** Verification passed. Both domains moved to `2dszepulmainnsd` and the badge changed to yellow **DNS Change Recommended**.
5. **Confirmed the live site.** `https://www.zepul.com` now serves exactly the same content as `https://2dszepulmainnsd.vercel.app` (identical response body). `https://zepul.com` returns 308 → `https://www.zepul.com`.

### Remaining step

`www` and the bare domain still route through the old project's hostname. This works today because Vercel routes by domain name, but **if the old `zepul-dev` project or team is deleted, `www.zepul.com` will stop resolving**.

In Cloudflare → `zepul.com` → DNS → Records:

| Action | Type | Name | Target | Proxy |
|---|---|---|---|---|
| Edit existing record | CNAME | `www` | `331daa0bb1189d9d.vercel-dns-017.com` | DNS only (grey cloud) |
| Delete | A | `zepul.com` | (both existing A records) | — |
| Add | CNAME | `@` | `331daa0bb1189d9d.vercel-dns-017.com` | DNS only (grey cloud) |

Then click Refresh on both domains in Vercel. They should show a blue ✓.

---

## Current DNS inventory (Cloudflare zone `zepul.com`)

These are all the records we could see from outside. The zone may contain others. **Do not delete these when editing DNS.**

| Type | Name | Value | Purpose |
|---|---|---|---|
| MX | `@` | `aspmx.l.google.com` (1), `alt1`/`alt2.aspmx.l.google.com` (5), `alt3`/`alt4.aspmx.l.google.com` (10) | Google Workspace email |
| CNAME | `www` | `zepul-user-website-zepul-dev.vercel.app` → *to be changed* | Marketing site |
| A | `@` | Vercel IPs → *to be replaced with CNAME* | Bare domain (redirects to www) |
| CNAME | `app` | `cname.vercel-dns.com` | Vercel app |
| A | `server` | `65.1.169.36` | AWS server |
| A | `backend` | `35.154.186.93` | AWS server |
| TXT | `_vercel` | 5 × `vc-domain-verify=…` | Vercel ownership proofs |

All records are **DNS only** (not proxied through Cloudflare).

---

## Follow-up actions

- [ ] Finish the [remaining step](#remaining-step).
- [ ] Record which login owns the Cloudflare account in the team password manager, and add a second admin so access doesn't depend on one person.
- [ ] Decide whether `app.zepul.com` should also move off the old `zepul-dev` Vercel team, and remove that team once nothing depends on it.
- [ ] Optional: after verification, the old `_vercel` TXT values for the `zepul-dev` account can be deleted.

---

## Lessons and reference

- **Check where DNS is hosted before editing records.** Namecheap → Domain List → Manage → **Nameservers**. If it says *Custom DNS*, the records live wherever those nameservers point.
- **Don't switch nameservers back to Namecheap casually.** Every record in the Cloudflare zone, including company email, stops working unless it's recreated first.
- **Keep Cloudflare's proxy off (grey cloud) for Vercel records.** Vercel handles SSL itself, and the orange-cloud proxy breaks its certificate issuance and verification.
- **Some office and home networks return wrong or empty DNS answers.** Check from outside using DNS-over-HTTPS instead of local `dig`:

  ```bash
  curl -s -H 'accept: application/dns-json' 'https://dns.google/resolve?name=www.zepul.com&type=CNAME'
  ```

- **If Vercel says "linked to another Vercel account" again:** add the TXT record Vercel shows at `_vercel` in Cloudflare and click Refresh. Alternatively, remove the domain from the other Vercel account's project.
