# Network sources and notices

`dossier networks refresh` downloads these feeds and stores derived ASN lists in the
`network_types` and `network_sources` tables (the latter keeps the last good copy of each
feed). `dossier networks sources` prints the same list.

| Source | What Dossier keeps | License |
| --- | --- | --- |
| Curated seed (`src/server/networks.ts`) | Cloud, relay and gateway ASNs | MIT (Dossier) |
| [X4BNet lists_vpn](https://github.com/X4BNet/lists_vpn) `input/datacenter/ASN.txt` | Datacenter/VPN ASNs and its residential exclusions | MIT, notice below |
| [brianhama/bad-asn-list](https://github.com/brianhama/bad-asn-list) | Hosting ASNs | MIT, notice below |
| AWS `ip-ranges.json`, Google Cloud `cloud.json`, Oracle `public_ip_ranges.json`, Azure service tags, DigitalOcean and Linode geofeeds | ASNs that announce each cloud's published ranges (counts only) | Published by each provider for public use |
| [iptoasn](https://iptoasn.com) (`dossier enrich build-asn`) | Local ASN table used to map those ranges | PDDL |

PeeringDB is not used: its acceptable use policy does not cover this kind of reuse.

## X4BNet lists_vpn

```
MIT License

Copyright (c) 2026 X4B (Mathew Heard)

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## brianhama/bad-asn-list

```
MIT License

Copyright (c) 2025 Brian Hamachek

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```
