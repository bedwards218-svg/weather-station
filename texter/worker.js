// Weather warning texter: checks the National Weather Service every minute for warnings, watches and advisories
// at one location and texts each new one through Twilio.
//
// Settings (Cloudflare → Worker → Settings → Variables and Secrets):
//   LAT, LON                       location to check (decimal degrees)
//   TO_NUMBER                      phone(s) to text, comma-separated, e.g. +14145551234,+14145555678
//   TWILIO_ACCOUNT_SID             starts with AC
//   TWILIO_AUTH_TOKEN              secret
//   TWILIO_FROM                    your Twilio number, e.g. +14145550000
//     or TWILIO_MESSAGING_SERVICE_SID (starts with MG) if your number sends through a Messaging Service
//   TEST_KEY                       any secret word; visit /test?key=WORD to send a test text
// Binding: KV namespace named SENT (remembers which warnings were already texted)
//   MORNING_TO                     phone(s) for the 7 AM forecast text, comma-separated
//   Open /morning-preview to see today's morning text without sending it.
// Cron trigger: * * * * *

const PAGE = "https://weather-station-steel.vercel.app/";

export default {
  async scheduled(event, env, ctx) {
    ctx.waitUntil(Promise.all([check(env), morning(env)]));
  },
  async fetch(req, env) {
    const url = new URL(req.url);
    if (url.pathname === "/test") {
      if (!env.TEST_KEY || url.searchParams.get("key") !== env.TEST_KEY) return new Response("Not allowed", { status: 403 });
      const out = [];
      for (const to of numbers(env)) {
        const r = await sms(env, to, `Test from your weather station: warning texts are working. ${PAGE}`);
        out.push(`${mask(to)}: ${r.ok ? "sent" : "Twilio error: " + (await r.text()).slice(0, 200)}`);
      }
      return new Response(out.join("\n"));
    }
    if (url.pathname === "/check") {
      if (!env.TEST_KEY || url.searchParams.get("key") !== env.TEST_KEY) return new Response("Not allowed", { status: 403 });
      return new Response(JSON.stringify(await check(env), null, 2), { headers: { "content-type": "application/json" } });
    }
    if (url.pathname === "/morning-preview") {
      return new Response((await morningText(env)) || "Couldn't build the forecast right now.", { headers: { "content-type": "text/plain; charset=utf-8" } });
    }
    if (url.pathname === "/morning") {
      if (!env.TEST_KEY || url.searchParams.get("key") !== env.TEST_KEY) return new Response("Not allowed", { status: 403 });
      return new Response(await morning(env, true));
    }
    return new Response("Weather warning texter is running.");
  },
};

async function check(env) {
  const res = await fetch(`https://api.weather.gov/alerts/active?point=${env.LAT},${env.LON}`, {
    headers: { "User-Agent": "weather-station-texter (personal use)", Accept: "application/geo+json" },
  });
  if (!res.ok) return { error: "NWS " + res.status };
  const data = await res.json();
  const log = [];
  for (const f of data.features || []) {
    const p = f.properties;
    if (!/warning|watch|advisory/i.test(p.event) || p.messageType === "Cancel" || p.status !== "Actual") continue;
    const key = "sent:" + f.id;
    if (await env.SENT.get(key)) { log.push("already sent: " + p.event); continue; }

    // NWS reissues a warning many times as it's updated; text the update only if the warning type changed
    const refs = (p.references || []).map(r => r["@id"] || r.identifier).filter(Boolean);
    let earlier = null;
    for (const id of refs) { const v = await env.SENT.get("sent:" + id); if (v) { earlier = v; break; } }
    if (earlier && earlier === p.event) {
      await env.SENT.put(key, p.event, { expirationTtl: 172800 });
      log.push("update of texted warning, skipped: " + p.event);
      continue;
    }

    const until = p.ends || p.expires;
    const time = until ? new Date(until).toLocaleString("en-US", { timeZone: "America/Chicago", weekday: "short", hour: "numeric", minute: "2-digit" }) : "";
    const what = (p.instruction || "").replace(/\s+/g, " ").trim().split(/(?<=\.)\s/)[0] || "";
    let body = `${earlier ? "Updated: " : ""}${p.event} at your house${time ? " until " + time : ""}. ${what}`.trim();
    body = body.slice(0, 280) + ` ${PAGE}`;

    // each number is tracked on its own, so a failed text is retried next minute without repeating the others
    let allOk = true;
    for (const to of numbers(env)) {
      const nk = key + "|" + to;
      if (await env.SENT.get(nk)) continue;
      const r = await sms(env, to, body);
      if (r.ok) { await env.SENT.put(nk, "1", { expirationTtl: 172800 }); log.push(`texted ${mask(to)}: ${p.event}`); }
      else { allOk = false; log.push(`Twilio error for ${mask(to)}: ${(await r.text()).slice(0, 200)}`); }
    }
    if (allOk) await env.SENT.put(key, p.event, { expirationTtl: 172800 });
  }
  return { checked: new Date().toISOString(), active: (data.features || []).length, log };
}

/* ---------- 7 AM forecast text ---------- */
const NWS_H = { "User-Agent": "weather-station-texter (personal use)", Accept: "application/geo+json" };
const getJSON = url => fetch(url, { headers: NWS_H }).then(r => (r.ok ? r.json() : null)).catch(() => null);

function chicagoNow() {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: "America/Chicago", year: "numeric", month: "2-digit", day: "2-digit", hour: "numeric", minute: "numeric", hour12: false })
    .formatToParts(new Date()).map(x => [x.type, x.value]));
  return { day: `${p.year}-${p.month}-${p.day}`, hour: +p.hour % 24, minute: +p.minute };
}

// runs every minute; sends once between 7:00 and 7:15 AM Central (handles daylight saving time)
async function morning(env, force = false) {
  const to = String(env.MORNING_TO || "").split(",").map(n => n.trim()).filter(Boolean);
  if (!to.length) return "MORNING_TO not set";
  const { day, hour, minute } = chicagoNow();
  if (!force && (hour !== 7 || minute > 15)) return "not 7 AM";
  const body = await morningText(env);
  if (!body) return "forecast unavailable, will retry next minute";
  const out = [];
  for (const n of to) {
    const k = `morning:${day}|${n}`;
    if (!force && (await env.SENT.get(k))) continue;
    const r = await sms(env, n, body);
    if (r.ok) { if (!force) await env.SENT.put(k, "1", { expirationTtl: 172800 }); out.push(`${mask(n)}: sent`); }
    else out.push(`${mask(n)}: Twilio error ${(await r.text()).slice(0, 200)}`);
  }
  return out.join("\n") || "already sent today";
}

async function morningText(env) {
  const pt = await getJSON(`https://api.weather.gov/points/${env.LAT},${env.LON}`);
  if (!pt) return null;
  const [fc, st] = await Promise.all([getJSON(pt.properties.forecast), getJSON(pt.properties.observationStations)]);
  const periods = fc?.properties?.periods;
  if (!periods?.length) return null;

  // right now, measured at the nearest station (usually the airport)
  let now = "";
  const sid = st?.features?.[0]?.properties?.stationIdentifier;
  const ob = sid ? (await getJSON(`https://api.weather.gov/stations/${sid}/observations/latest`))?.properties : null;
  if (ob && ob.temperature?.value != null && Date.now() - new Date(ob.timestamp) < 2 * 3600000) {
    const t = ob.temperature.value * 9 / 5 + 32;
    const w = ob.windSpeed?.value == null ? null : ob.windSpeed.value * (/m_s-1/.test(ob.windSpeed.unitCode) ? 2.23694 : 0.621371);
    let feels = ob.windChill?.value != null ? ob.windChill.value * 9 / 5 + 32 : ob.heatIndex?.value != null ? ob.heatIndex.value * 9 / 5 + 32 : null;
    if (feels == null && w != null && t <= 50 && w >= 3) feels = 35.74 + 0.6215 * t - 35.75 * w ** 0.16 + 0.4275 * t * w ** 0.16; // NWS wind chill formula
    const dirs = ["N","NNE","NE","ENE","E","ESE","SE","SSE","S","SSW","SW","WSW","W","WNW","NW","NNW"];
    const wd = ob.windDirection?.value;
    const wind = w == null ? "" : Math.round(w) === 0 ? "calm winds" : `wind ${wd == null ? "" : dirs[Math.round(wd / 22.5) % 16] + " "}${Math.round(w)} mph`;
    now = `Right now: ${Math.round(t)}F` + (feels != null && Math.abs(feels - t) >= 2 ? `, feels like ${Math.round(feels)}F` : "") + (wind ? `, ${wind}` : "") + ".";
  }

  const p0 = periods[0], p1 = periods[1];
  const hi = p0.isDaytime ? p0.temperature : null;
  const lo = p0.isDaytime ? p1?.temperature : p0.temperature;
  const pop = p0.probabilityOfPrecipitation?.value ?? 0;
  const lines = [
    "Good morning my loving wife, here is the weather forecast for today.",
    "",
    now,
    `Today: ${p0.shortForecast}.` + (hi != null ? ` High ${hi}F` : "") + (lo != null ? `${hi != null ? "," : ""} low tonight ${lo}F` : "") + ".",
    `Wind: ${p0.windDirection} ${p0.windSpeed}.`,
    pop > 0 ? `Chance of rain or snow: ${pop}%.` : "No rain or snow expected.",
    "",
    p0.detailedForecast,
  ];
  return lines.filter((l, i) => l !== "" || i === 1 || i === 6).join("\n").replace(/\n{3,}/g, "\n\n").replace(/[\u00b0]/g, "").trim();
}

const numbers = env => String(env.TO_NUMBER || "").split(",").map(n => n.trim()).filter(Boolean);
const mask = n => n.slice(0, -4).replace(/\d/g, "•") + n.slice(-4);

function sms(env, to, body) {
  const form = new URLSearchParams({ To: to, Body: body });
  if (env.TWILIO_MESSAGING_SERVICE_SID) form.set("MessagingServiceSid", env.TWILIO_MESSAGING_SERVICE_SID);
  else form.set("From", env.TWILIO_FROM);
  return fetch(`https://api.twilio.com/2010-04-01/Accounts/${env.TWILIO_ACCOUNT_SID}/Messages.json`, {
    method: "POST",
    headers: {
      Authorization: "Basic " + btoa(`${env.TWILIO_ACCOUNT_SID}:${env.TWILIO_AUTH_TOKEN}`),
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: form,
  });
}
