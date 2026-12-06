// Try the domain guide against real domains (live DNS, no Cloudflare API):
//   npx esbuild scripts/domain-check.ts --bundle --platform=node --outfile=/tmp/domain-check.js && node /tmp/domain-check.js www.example.com
// Prints the detected provider, what DNS shows and the diagnosis.
import { dnsSnapshot, findZone } from "../src/capabilities/domains/domain-dns";
import { diagnose, buildGuide, guideText } from "../src/capabilities/domains/domain-guide";

async function main() {
  const hosts = process.argv.slice(2);
  for (const h of hosts) {
    const zone = (await findZone(h)).zone;
    const apex = h === "www." + zone ? zone : null;
    const s = await dnsSnapshot({ hostname: h, apexHostname: apex });
    const d = diagnose({ hostname: h, snap: s, provider: s.provider, cfStatus: null, sslStatus: null, apexHostname: apex });
    console.log("==", h, "| zone", s.zone, "| found", s.zoneFound, "| provider", s.provider, "| ns", s.nameservers.slice(0, 2).join(","), "| changing", s.nsChanging);
    console.log("   host", JSON.stringify(s.host), s.doubled ? "doubled " + JSON.stringify(s.doubled) : "");
    console.log("   stage", d.stage, "|", d.summary);
    if (d.apex) console.log("   apex", d.apex.ok, "|", d.apex.check.weSee || "", "|", d.apex.check.fix || "");
  }
  if (process.env.SHOW_GUIDE) {
    console.log("\n" + guideText(buildGuide({ hostname: "www.example.com", zone: "example.com", provider: process.env.SHOW_GUIDE as any })));
  }
}
main();
