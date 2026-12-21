# 对话页 UI 回归（Playwright）：用假的 follow / $events 帧驱动真实页面，验证流式气泡、工具卡、审批卡、提问卡的渲染与应答载荷。
# 用法：python3 scripts/e2e_dsh_ui.py [http://127.0.0.1:8791]   （需要账房服务已接入 DSH；不调用模型）
import asyncio, json, sys
from playwright.async_api import async_playwright
base = sys.argv[1] if len(sys.argv) > 1 else "http://127.0.0.1:8791"
T = 1_700_000_000_000
def ev(t, seq, data): return {"type": "event", "event": {"type": t, "seq": seq, "time": T + seq * 1000, "data": data}}
async def main():
    ok = True
    async with async_playwright() as p:
        b = await p.chromium.launch(); pg = await b.new_page(viewport={"width": 1440, "height": 900})
        errs = []
        pg.on("pageerror", lambda e: errs.append(str(e)))
        pg.on("console", lambda m: errs.append(m.text) if m.type == "error" else None)
        await pg.goto(base + "/#/chat"); await pg.wait_for_selector("#chat-col", timeout=15000); await pg.wait_for_timeout(800)
        sid = await pg.evaluate("() => { const s = Dsh.visibleSessions()[0]; return s && s.sessionId; }")
        assert sid, "没有可用的 DSH 会话"
        await pg.evaluate("""(sid) => {
          window.__h = {}; window.__calls = [];
          const rpc = Dsh.rpc;
          Dsh.openStream = (ep, args, h) => { __h[ep] = h; return { id: 'fake', opened: false }; };
          Dsh.S.mux.streams.forEach(st => { if (st.endpoint === '$events') __h['$events'] = { onItem: st.onItem }; });   // 已打开的真实 $events 流：借用它的处理器
          const origOpen = Dsh.S.mux.open.bind(Dsh.S.mux);
          Dsh.S.mux.open = (ep, args, h) => { if (ep === '$events') { __h['$events'] = h; return { id: 'fake' }; } return origOpen(ep, args, h); };
          const realFetch = window.fetch;
          window.fetch = async (url, init) => {
            if (typeof url === 'string' && url.endsWith('/api/dsh/rpc') && init && init.body && JSON.parse(init.body).method === '$events/result') {
              const body = JSON.parse(init.body); __calls.push(body.args);
              return new Response(JSON.stringify({ result: { ok: true, value: {} } }), { status: 200, headers: { 'Content-Type': 'application/json' } });
            }
            return realFetch(url, init);
          };
          history.pushState(null, '', '#/chat/' + sid); renderRoute();
        }""", sid)
        await pg.wait_for_function("() => window.__h && __h['session/follow']")
        f = "__h['session/follow'].onItem(%s)"
        await pg.evaluate(f % json.dumps({"type": "snapshot", "header": {"id": sid}, "cursor": 3, "hasMore": False, "projections": {"asOfSeq": 3, "values": {}}, "records": [
            ev("user/message", 1, {"role": "user", "id": "m1", "content": [{"type": "text", "text": "调用 ai_ledger_status 看看账房服务状态"}], "source": {"kind": "user-rpc", "rpcId": "r1"}}),
            ev("turn/start", 2, {"turn": 1}), ev("step/start", 3, {"turn": 1, "step": 1})]}))
        await pg.evaluate(f % json.dumps({"type": "assistant-stream", "frame": {"type": "start", "attemptId": "a1", "revision": 1, "startedAfterSeq": 3, "turn": 1, "step": 1}}))
        for i, t in enumerate(["先", "看看", "服务", "状态"]):
            await pg.evaluate(f % json.dumps({"type": "assistant-stream", "frame": {"type": "chunk", "attemptId": "a1", "revision": 1, "index": i, "chunk": {"type": "text-delta", "index": 0, "text": t}}})); await pg.wait_for_timeout(60)
        await pg.evaluate(f % json.dumps({"type": "assistant-stream", "frame": {"type": "chunk", "attemptId": "a1", "revision": 1, "index": 1, "chunk": {"type": "tool-call-delta", "index": 1, "id": "c1", "name": "ai_ledger_status", "argumentsDelta": "{}"}}}))
        await pg.wait_for_timeout(300)
        live = await pg.evaluate("() => ({ live: !!document.querySelector('.msg.live'), text: document.querySelector('.msg.live .bubble.md')?.textContent, wait: document.querySelector('[data-wait]')?.textContent })")
        print("mid-stream:", live); ok &= live["live"] and "先看看服务状态" in (live["text"] or "")
        await pg.screenshot(path="shots/dsh-ui-streaming.png")
        await pg.evaluate(f % json.dumps(ev("tool/call", 4, {"turn": 1, "step": 1, "callId": "c1", "name": "ai_ledger_status", "arguments": "{}"})))
        await pg.evaluate(f % json.dumps({"type": "assistant-stream", "frame": {"type": "end", "attemptId": "a1", "revision": 1, "index": 2, "outcome": {"kind": "committed", "eventType": "assistant/message", "seq": 5}}}))
        await pg.evaluate(f % json.dumps(ev("assistant/message", 5, {"turn": 1, "step": 1, "message": {"role": "assistant", "id": "m3", "content": [{"type": "text", "text": "先看看服务状态"}, {"type": "tool-call", "id": "c1", "name": "ai_ledger_status", "arguments": "{}"}], "source": {"kind": "model"}}, "usage": {"inputTokens": 1200, "outputTokens": 30, "totalTokens": 1230}})))
        await pg.evaluate(f % json.dumps(ev("tool/result", 6, {"turn": 1, "step": 1, "message": {"role": "tool", "id": "m2", "toolCallId": "c1", "isError": False, "content": [{"type": "text", "text": "{\"ok\":true,\"vouchers\":95}"}]}, "meta": {"exitCode": 0}})))
        await pg.evaluate(f % json.dumps(ev("step/end", 7, {"turn": 1, "step": 1})))
        await pg.evaluate(f % json.dumps(ev("step/start", 8, {"turn": 1, "step": 2})))
        # 审批卡（沙箱提权）
        await pg.evaluate("__h['$events'].onItem(%s)" % json.dumps({"type": "waterfall", "event": "approval/request", "eventId": "e1", "agentId": sid, "request": {"toolName": "bash", "reason": "escalate sandbox to danger-full-access: 需要写入 ~/dsh 以外的目录"}}))
        await pg.wait_for_timeout(400)
        appr = await pg.evaluate("() => ({ card: !!document.querySelector('.interact.approval'), text: document.querySelector('.interact.approval')?.innerText })")
        print("approval:", appr); ok &= appr["card"]
        await pg.screenshot(path="shots/dsh-ui-approval.png")
        await pg.click('[data-act="dsh-approve"]'); await pg.wait_for_timeout(300)
        calls = await pg.evaluate("() => __calls")
        print("answer calls:", json.dumps(calls, ensure_ascii=False)); ok &= any(c.get("eventId") == "e1" and c.get("outcome", {}).get("value") == "allowed-once" and c.get("clientId") for c in calls)
        # 第二步：最终回复
        await pg.evaluate(f % json.dumps({"type": "assistant-stream", "frame": {"type": "start", "attemptId": "a2", "revision": 1, "startedAfterSeq": 8, "turn": 1, "step": 2}}))
        for i, t in enumerate(["账房", "服务正常", "，凭证 95 张。"]):
            await pg.evaluate(f % json.dumps({"type": "assistant-stream", "frame": {"type": "chunk", "attemptId": "a2", "revision": 1, "index": i, "chunk": {"type": "text-delta", "index": 0, "text": t}}})); await pg.wait_for_timeout(60)
        await pg.evaluate(f % json.dumps({"type": "assistant-stream", "frame": {"type": "end", "attemptId": "a2", "revision": 1, "index": 1, "outcome": {"kind": "committed", "eventType": "assistant/message", "seq": 9}}}))
        await pg.evaluate(f % json.dumps(ev("assistant/message", 9, {"turn": 1, "step": 2, "message": {"role": "assistant", "id": "m9", "content": [{"type": "text", "text": "账房服务正常，凭证 95 张。"}], "source": {"kind": "model"}}, "usage": {"inputTokens": 1300, "outputTokens": 12, "totalTokens": 1312}})))
        await pg.evaluate(f % json.dumps(ev("step/end", 10, {"turn": 1, "step": 2})))
        await pg.evaluate(f % json.dumps(ev("turn/end", 11, {"turn": 1, "reason": {"kind": "completed"}})))
        await pg.wait_for_timeout(500)
        done = await pg.evaluate("() => ({ live: !!document.querySelector('.msg.live'), worklogs: document.querySelectorAll('.worklog').length, steps: document.querySelectorAll('.worklog .step').length, tail: document.querySelector('.turn-tail')?.innerText, last: Array.from(document.querySelectorAll('.msg.assistant .bubble.md')).pop()?.textContent })")
        print("done:", done); ok &= (not done["live"]) and done["steps"] == 1 and "已完成" in (done["tail"] or "") and "凭证 95 张" in (done["last"] or "")
        await pg.screenshot(path="shots/dsh-ui-done.png")
        # 提问卡
        await pg.evaluate("__h['$events'].onItem(%s)" % json.dumps({"type": "waterfall", "event": "user-questions/request", "eventId": "e2", "agentId": sid, "request": {"questions": [{"id": "q1", "header": "确认", "question": "要现在提交申报吗？", "options": [{"label": "现在提交", "description": "立刻去电子税务局"}, {"label": "只生成申报包", "description": "不提交"}], "multiSelect": False}, {"id": "q2", "question": "备注？"}]}}))
        await pg.wait_for_timeout(300)
        await pg.screenshot(path="shots/dsh-ui-question.png")
        await pg.check('.question[data-qid="q1"] input[value="1"]')
        await pg.fill('.question[data-qid="q2"] .q-custom', "先别提交")
        await pg.click('[data-act="dsh-answer"]'); await pg.wait_for_timeout(300)
        calls = await pg.evaluate("() => __calls")
        ans = [c for c in calls if c.get("eventId") == "e2"]
        print("question answers:", json.dumps(ans, ensure_ascii=False))
        ok &= bool(ans) and ans[0]["outcome"]["value"]["answers"] == [{"id": "q1", "selected": ["只生成申报包"]}, {"id": "q2", "selected": [], "custom": "先别提交"}]
        print("errors:", errs); ok &= not errs
        await b.close()
    print("UI E2E", "PASS" if ok else "FAIL"); sys.exit(0 if ok else 1)
asyncio.run(main())