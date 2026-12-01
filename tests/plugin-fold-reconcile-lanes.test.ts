import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { once } from "node:events";
import test, { after } from "node:test";
import type { CompressionBlock, CoreMessage } from "acp-kernel";
import type { ProxyOptions } from "../src/config.ts";
import { rmrf } from "./tmp-rm.ts";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "bili-fold-reconcile-lanes-"));
for (const key of ["XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CONFIG_HOME", "XDG_CACHE_HOME"]) process.env[key] = path.join(home, key);
process.env.BILI_CONFIG_FILE = path.join(home, "config.json");
process.env.BILI_SESSIONS_DIR = path.join(home, "sessions");
after(() => rmrf(home));

const { defaultConfig } = await import("acp-kernel");
const { createSession, listSessions, _resetSessionsForTest } = await import("../src/session.ts");
const { reconcilePluginFoldCallIds, _resetPluginStateForTest } = await import("../src/plugin.ts");
const { SessionStore, _setStoreForTest } = await import("../src/persist.ts");
const { _setForTest: setRegistryForTest } = await import("../src/registry.ts");
const { startServer } = await import("../src/server.ts");

// — Unit: the tool-name fix is lane-agnostic, so it is pinned here without a wire —

function legacyBlock(blockId: string): CompressionBlock {
    return {
        blockId, runId: "r1", tier: 1, summary: "s",
        directMessageIds: [], effectiveMessageIds: [], directBlockIds: [],
        compressedTokens: 0, createdAt: 0, survivedCount: 0, generation: "young",
        active: true, compressCallId: "plugin_1234", startRef: "m00002", endRef: "m00007",
    };
}

const ARGS = { content: [{ startId: "m00002", endId: "m00007", topic: "t", summary: "The earlier fixture messages establish the completed setup; preserve the retained tail." }] };
const RECEIPT = "[Compressed m00002..m00007]\n · b001 full summary 100ch";

function compressPair(toolName: string, callId: string): CoreMessage[] {
    return [
        { id: `call_${callId}`, role: "assistant", contentType: "tool-call", toolName, toolCallId: callId, text: JSON.stringify(ARGS) },
        { id: `res_${callId}`, role: "tool", contentType: "tool-result", toolCallId: callId, text: RECEIPT },
    ];
}

test("reconcilePluginFoldCallIds accepts an mcp__bili__compress carrier (#8082)", () => {
    _setStoreForTest(new SessionStore({ enabled: false }));
    const session = createSession("s-mcp");
    const block = legacyBlock("b001");
    session.state.blocks.push(block);
    const changed = reconcilePluginFoldCallIds(session, compressPair("mcp__bili__compress", "call_mcp_1"));
    assert.equal(changed, 1);
    assert.equal(block.compressCallId, "call_mcp_1");
});

test("reconcilePluginFoldCallIds still accepts a bare compress carrier (regression)", () => {
    _setStoreForTest(new SessionStore({ enabled: false }));
    const session = createSession("s-bare");
    const block = legacyBlock("b001");
    session.state.blocks.push(block);
    const changed = reconcilePluginFoldCallIds(session, compressPair("compress", "call_bare_1"));
    assert.equal(changed, 1);
    assert.equal(block.compressCallId, "call_bare_1");
});

test("reconcilePluginFoldCallIds rejects a foreign mcp__<other>__compress carrier", () => {
    _setStoreForTest(new SessionStore({ enabled: false }));
    const session = createSession("s-foreign");
    const block = legacyBlock("b001");
    session.state.blocks.push(block);
    const changed = reconcilePluginFoldCallIds(session, compressPair("mcp__other__compress", "call_foreign"));
    assert.equal(changed, 0);
    assert.match(block.compressCallId!, /^plugin_/);
});

// — Integration: the chat-completions lane (opencode/dsh) was the one missing the call —

function okJson(): string {
    return JSON.stringify({
        id: "chatcmpl-1",
        object: "chat.completion",
        choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 10, completion_tokens: 3, total_tokens: 13 },
    });
}

async function chatRig() {
    const upstream = http.createServer((req, res) => {
        req.on("data", () => {});
        req.on("end", () => {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(okJson());
        });
    });
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    const origin = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;
    _setStoreForTest(new SessionStore({ enabled: false }));
    setRegistryForTest({});
    _resetSessionsForTest();
    _resetPluginStateForTest();
    const opts: ProxyOptions = {
        port: 0, host: "127.0.0.1", upstream: origin,
        routes: { [origin]: { models: { "gpt-identity": { context: 200_000 } } } },
        modelContextLimit: 200_000, kernelConfig: defaultConfig(200_000),
        compress: { injectTool: true, injectNudge: false }, promptCache: { routing: "auto" },
        sessionHeader: "x-acp-session", log: false, debug: false, passthrough: false,
        autoUpdate: false, autoRestartOnUpdate: false, updateTag: "latest", streamErrorShape: "protocol",
        passthroughSource: null, advisoryCheck: false, releaseNotesCheck: false,
        compat: { roles: {} }, mitm: { enabled: false, domains: [] },
    };
    const proxy = await startServer(opts);
    await once(proxy, "listening");
    const base = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`;
    const cid = "fold-reconcile-openai";
    const seed = Array.from({ length: 20 }, (_, i) => ({ role: i % 2 === 0 ? "user" : "assistant", content: `seed ${i} ${"x".repeat(2000)}` }));
    const post = async (messages: unknown[]) => {
        const r = await fetch(`${base}/bili/${origin}/v1/chat/completions`, {
            method: "POST",
            headers: { "content-type": "application/json", "x-bili-plugin": "test-agent", "x-bili-plugin-conversation": cid },
            body: JSON.stringify({ model: "gpt-identity", max_tokens: 64_000, messages }),
        });
        assert.equal(r.status, 200, await r.text());
        return r;
    };
    const tool = async (body: Record<string, unknown>) => {
        const r = await fetch(`${base}/__bili/plugin/tool`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ conversationId: cid, tool: "compress", ...body }) });
        return { status: r.status, data: await r.json() as { ok?: boolean; result?: string } };
    };
    return { seed, post, tool, session: () => listSessions()[0]!, close: async () => {
        await new Promise<void>((resolve, reject) => proxy.close(e => e ? reject(e) : resolve()));
        await new Promise<void>((resolve, reject) => upstream.close(e => e ? reject(e) : resolve()));
    } };
}

test("chat-completions lane reconciles a legacy plugin_ block before session end (#8082)", async () => {
    const h = await chatRig();
    try {
        await h.post(h.seed);
        const out = await h.tool({ args: ARGS });
        assert.equal(out.status, 200, out.data.result);
        const block = h.session().state.blocks.at(-1)!;
        assert.match(block.compressCallId!, /^plugin_/);
        const messages = [
            ...h.seed,
            { role: "assistant", content: null, tool_calls: [{ id: "call_legacy_success", type: "function", function: { name: "mcp__bili__compress", arguments: JSON.stringify(ARGS) } }] },
            { role: "tool", tool_call_id: "call_legacy_success", content: out.data.result! },
        ];
        await h.post(messages);
        assert.equal(h.session().state.blocks.at(-1)?.compressCallId, "call_legacy_success");
    } finally { await h.close(); }
});
