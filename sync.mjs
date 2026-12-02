// Ежедневная синхронизация кода MWS с основным сервером (workflow sync.yml, запускает watch.mjs раз в сутки ночью).
// 27.11.2026: failover-sync не запускался с 05.11, и при переключении на MWS ушли старые релизы сайтов.
// Порядок: ВМ MWS включить (если выключена) -> failover-sync на MWS (по SSH-ключу дозора, в фоне) -> дождаться ->
// вернуть ВМ в паузу. Если в это время MWS не в ожидании (идёт или завершилось переключение) - ничего не трогаем и ВМ не выключаем.
import { getVm, powerOf, specPowerOf, waitPower, setPower, gate, mwsStatus } from "./mws.mjs";

const env = (n) => process.env[n] ?? "";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function telegram(text) {
  await fetch(`https://api.telegram.org/bot${env("TG_TOKEN")}/sendMessage`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ chat_id: env("TG_CHAT"), text }),
  });
}
const parse = (out) => Object.fromEntries(out.split("\n").filter((l) => l.includes("=")).map((l) => {
  const i = l.indexOf("="); return [l.slice(0, i).trim(), l.slice(i + 1).trim()];
}));

let woke = false;
let ok = false;
try {
  const vm0 = await getVm();
  const power = powerOf(vm0), spec = specPowerOf(vm0);
  console.log(`ВМ MWS: status ${power}, spec ${spec}`);
  if (power === "ON" && spec === "OFF")
    throw new Error("ВМ MWS зависла в выключении (в API status ON, заказано OFF). В консоли MWS: ВМ vm-kanwoy, «Выключить», дождаться «Остановлена», затем workflow sync");
  if (power !== "ON") {
    console.log(`ВМ MWS ${power}, включаю`);
    await setPower("ON");
    woke = true;
  }
  let st = mwsStatus();
  for (let i = 0; i < 32 && !st.reachable; i++) { await sleep(15000); st = mwsStatus(); }
  if (!st.reachable) throw new Error(`MWS не отвечает по SSH 8 минут после включения (status ${powerOf(await getVm())}${woke ? "" : ", ВМ уже числилась включённой: возможно, зависла операция MWS, проверить в консоли"})`);
  if (!["standby", "returned"].includes(st.mode)) {
    console.log(`режим MWS ${st.mode}: синхронизацию пропускаю, ВМ не трогаю`);
    woke = false;
    process.exit(0);
  }
  if (st.mode === "returned") gate("standby");   // failover-sync работает только в standby
  // до 3 попыток: обрыв связи MWS-main посреди rsync (02.12.2026 в 01:04 один обрыв SSH, код 255) лечится повтором,
  // rsync докачивает разницу. Другие причины сбоя повторять нет смысла.
  const TRANSIENT = /код (255|30|35|12)\b|Broken pipe|Connection (reset|closed|timed out)|timeout in data/i;
  let status;
  for (let attempt = 1; attempt <= 3; attempt++) {
    console.log(gate("sync"));
    status = { running: "1" };
    for (let i = 0; i < 160 && status.running !== "0"; i++) {   // до ~55 минут
      await sleep(20000);
      status = parse(gate("sync-status"));
    }
    if (status.running !== "0") throw new Error("синхронизация идёт больше 55 минут");
    const syncedAt = Date.parse(status["synced-at"]?.split(" ")[0] ?? "");
    ok = Number.isFinite(syncedAt) && Date.now() - syncedAt < 2 * 3600_000;
    console.log(`итог (попытка ${attempt}): synced-at=${status["synced-at"]} ok=${ok} last=${status.last}`);
    if (ok || attempt === 3 || !TRANSIENT.test(status.last ?? "")) break;
    console.log("обрыв связи, повторяю через минуту");
    await sleep(60000);
  }
  if (!ok) throw new Error(`синхронизация не дошла до конца: ${status.last ?? "нет данных"}`);
} catch (e) {
  console.error(e);
  await telegram(`Ночная синхронизация кода MWS не прошла: ${String(e.message).slice(0, 300)}. Резерв может быть на старых релизах. Журнал на MWS: /var/log/failover.log. Повторить: workflow sync.`);
  process.exitCode = 1;
} finally {
  if (woke) {
    try {
      const st = mwsStatus();
      if (st.reachable && ["standby", "returned"].includes(st.mode)) {
        gate("standby");
        console.log(await setPower("OFF"));
        const p = await waitPower("OFF");
        console.log(`ВМ MWS после выключения: status ${p}`);
        if (p !== "OFF") await telegram(`Синхронизация MWS прошла, но ВМ не выключилась за 5 минут (status ${p}). В консоли MWS: vm-kanwoy, «Выключить». Иначе следующая ночь не пройдёт, а ВМ оплачивается как включённая.`);
      } else console.log(`ВМ не выключаю: режим ${st.mode}`);
    } catch (e) {
      console.error(e);
      await telegram(`Синхронизация кода MWS закончилась, но ВМ MWS не получилось выключить: ${String(e.message).slice(0, 200)}. Проверь MWS в панели MWS Cloud (около 100 ₽ в сутки, пока включена).`);
    }
  }
}
