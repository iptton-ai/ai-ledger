# 语音输入 E2E（Playwright + Chromium 假麦克风）：真实页面录音管线 → speech Remote 载荷格式 → 文本回填输入框。
# 用法：python3 scripts/e2e_voice.py [http://127.0.0.1:8791]
# 说明：speech/catalog 与 speech/transcribe 用 fetch 桩应答（确定性断言）；
#       「页面 → 网关 → 真 DSH → DeepSeek 云端识别」的识别链路由独立 DSH 实例 curl 验证（见 docs/11）。
#       校验点：录音按钮状态、audioBase64 为 canonical 16kHz 单声道 PCM16 WAV（44 字节头、data@36）、
#               载荷形状 {request:{audioBase64}}、识别文本进入 #chat-input、无页面错误。
import asyncio, base64, json, sys
from playwright.async_api import async_playwright

base = sys.argv[1] if len(sys.argv) > 1 else "http://127.0.0.1:8791"

CATALOG = {
    "maxAudioBytes": 4194304, "maxDurationSeconds": 120,
    "providers": [
        {"id": "deepseek-asr", "name": "DeepSeek", "location": "cloud", "languages": ["auto"], "preparation": {"phase": "ready"}},
        {"id": "sensevoice-local", "name": "SenseVoiceSmall (INT8)", "location": "host-local", "languages": ["auto", "zh"], "preparation": {"phase": "standby"}},
    ],
    "selection": {"mode": "auto", "providerId": "deepseek-asr", "language": "auto"},
}
TRANSCRIBE = {"text": "语音输入测试成功，从 DSH 识别服务回来。", "audioSeconds": 2.0, "inferenceSeconds": 0.4}

STUB = """([cat, tr]) => {
  const orig = window.fetch;
  window.__voice = { catalog: 0, transcribe: null };
  window.fetch = (url, opts) => {
    if (typeof url === 'string' && url.includes('/api/dsh/rpc') && opts && opts.body) {
      let body; try { body = JSON.parse(opts.body); } catch { body = null; }
      if (body && body.method === 'speech/catalog') {
        window.__voice.catalog++;
        return Promise.resolve(new Response(JSON.stringify({ result: { ok: true, value: cat } }), { headers: { 'content-type': 'application/json' } }));
      }
      if (body && body.method === 'speech/transcribe') {
        window.__voice.transcribe = body;
        return Promise.resolve(new Response(JSON.stringify({ result: { ok: true, value: tr } }), { headers: { 'content-type': 'application/json' } }));
      }
    }
    return orig(url, opts);
  };
}"""

async def main():
    async with async_playwright() as p:
        b = await p.chromium.launch(args=[
            "--use-fake-ui-for-media-stream",
            "--use-fake-device-for-media-stream",
            "--autoplay-policy=no-user-gesture-required",
        ])
        pg = await b.new_page(viewport={"width": 1440, "height": 900})
        errs = []
        pg.on("pageerror", lambda e: errs.append("pageerror: " + str(e)))
        pg.on("console", lambda m: errs.append("console.error: " + m.text) if m.type == "error" else None)
        await pg.goto(base + "/#/chat")
        await pg.wait_for_selector("#dsh-voice-btn", timeout=20000)
        await pg.evaluate(STUB, [CATALOG, TRANSCRIBE])
        await pg.click("#dsh-voice-btn")            # 开始录音
        await pg.wait_for_timeout(1800)             # 假麦克风发声 ~1.8s
        rec_on = await pg.evaluate("() => document.getElementById('dsh-voice-btn').classList.contains('rec')")
        await pg.click("#dsh-voice-btn")            # 结束 → 转写
        await pg.wait_for_function("() => window.__voice && window.__voice.transcribe", timeout=15000)
        await pg.wait_for_timeout(400)
        text = await pg.evaluate("() => document.getElementById('chat-input').value")
        cap = await pg.evaluate("() => window.__voice.transcribe")
        catalog_calls = await pg.evaluate("() => window.__voice.catalog")
        await b.close()

        audio = base64.b64decode(cap["args"]["request"]["audioBase64"])
        def u32(o): return int.from_bytes(audio[o:o + 4], "little")
        def u16(o): return int.from_bytes(audio[o:o + 2], "little")
        wav = {
            "riff@0": audio[0:4] == b"RIFF",
            "wave@8": audio[8:12] == b"WAVE",
            "fmt@12": audio[12:16] == b"fmt ",
            "fmtSize16": u32(16) == 16,
            "pcmFmt": u16(20) == 1,
            "mono": u16(22) == 1,
            "rate16000": u32(24) == 16000,
            "byteRate32000": u32(28) == 32000,
            "blockAlign2": u16(32) == 2,
            "bits16": u16(34) == 16,
            "data@36": audio[36:40] == b"data",
            "riffLen": u32(4) == len(audio) - 8,
            "dataLen": u32(40) == len(audio) - 44,
            "hasAudio": len(audio) > 1000,
        }
        other_args = {k: v for k, v in cap["args"]["request"].items() if k != "audioBase64"}
        ok = bool(rec_on) and all(wav.values()) and TRANSCRIBE["text"] in text and not errs
        print(json.dumps({
            "ok": ok, "recordingState": rec_on, "catalogCalls": catalog_calls,
            "wavChecks": wav, "wavBytes": len(audio),
            "transcribeExtraArgs": other_args,
            "inputTextTail": text[-120:],
            "pageErrors": errs[:5],
        }, ensure_ascii=False, indent=1))
        sys.exit(0 if ok else 1)

asyncio.run(main())
