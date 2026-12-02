const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const { webcrypto } = require("node:crypto");
const { TextEncoder, TextDecoder } = require("node:util");

function varint(data, state) {
  let value = 0n, shift = 0n;
  for (let i = 0; i < 10; i++) {
    const byte = BigInt(data[state.pos++]);
    value |= (byte & 0x7fn) << shift;
    if (!(byte & 0x80n)) return Number(value);
    shift += 7n;
  }
  throw new Error("invalid varint");
}
function fields(input) {
  const data = input instanceof Uint8Array ? input : new Uint8Array(input);
  const state = { pos: 0 }, out = [];
  while (state.pos < data.length) {
    const key = varint(data, state), field = key >>> 3, wire = key & 7;
    if (wire === 0) out.push([field, wire, varint(data, state)]);
    else if (wire === 2) {
      const length = varint(data, state);
      out.push([field, wire, data.slice(state.pos, state.pos + length)]);
      state.pos += length;
    } else throw new Error(`unexpected wire ${wire}`);
  }
  return out;
}
const bytes = (rows, field) => rows.find(([f, w]) => f === field && w === 2)?.[2];
const integer = (rows, field) => rows.find(([f, w]) => f === field && w === 0)?.[2];
const string = (rows, field) => new TextDecoder().decode(bytes(rows, field) || new Uint8Array());

test("runtime uses delivery-first then acquire -> query purchase -> token delivery", async () => {
  const calls = [];
  const relays = [];
  let parseDeliveryCount = 0;
  const baseClient = {
    buildHeaders: () => ({ Authorization: "Bearer test", "X-DFE-Encoded-Targets": "stale" }),
    relayUrl: (target, headers) => { relays.push({ target, headers: { ...headers } }); return target; },
    details: async packageName => ({
      auth: { authToken: "test", gsfId: "1" },
      app: { package: packageName, versionCode: 2 },
      raw: new Uint8Array()
    }),
    parsePurchase: () => calls.length === 2 ? "" : "delivery-token",
    parseDelivery: () => {
      parseDeliveryCount += 1;
      if (parseDeliveryCount < 3) return { versionCode: 0, base: { name: "base.apk", url: "", cookies: [] }, splits: [], additional: [] };
      return { versionCode: 2, base: { name: "base.apk", url: "https://play.googleapis.com/download/base.apk", cookies: [] }, splits: [], additional: [] };
    },
    search: async () => []
  };
  const sessionStorage = { getItem: () => null, setItem: () => {}, removeItem: () => {} };
  const window = {
    GooglePlayClient: baseClient,
    PlayTransport: { getApiOrigin: () => "https://worker.example" },
    fetch: async (url, init = {}) => {
      calls.push({ url: String(url), init });
      return new Response(new Uint8Array([1]), { status: 200 });
    }
  };
  class MutationObserver { observe() {} }
  const document = { documentElement: {}, querySelectorAll: () => [] };
  const context = vm.createContext({
    window, document, MutationObserver, sessionStorage,
    TextEncoder, TextDecoder, URL, URLSearchParams, Uint8Array, Response,
    crypto: webcrypto, btoa, console, Math, BigInt
  });
  context.globalThis = context;
  vm.runInContext(fs.readFileSync("js/runtime-fixes.js", "utf8"), context);

  const result = await window.GooglePlayClient.resolve("com.arslan.vkdatingapp1", "arm64", {});
  assert.equal(result.delivery.base.name, "com.arslan.vkdatingapp1-2.apk");
  assert.equal(calls.length, 4);

  const initialDelivery = new URL(calls[0].url);
  assert.equal(initialDelivery.pathname, "/fdfe/delivery");
  assert.equal(initialDelivery.searchParams.get("dtok"), null);

  assert.equal(calls[1].url, "https://android.clients.google.com/fdfe/acquire");
  assert.equal(calls[1].init.method, "POST");
  assert.equal(calls[1].init.headers["Content-Type"], "application/x-protobuf");
  const top = fields(calls[1].init.body);
  const pkg = fields(bytes(top, 1));
  const payload = fields(bytes(pkg, 1));
  const version = fields(bytes(top, 12));
  const m30 = fields(bytes(top, 30));
  assert.equal(string(payload, 1), "com.arslan.vkdatingapp1");
  assert.equal(integer(payload, 2), 1);
  assert.equal(integer(payload, 3), 3);
  assert.equal(integer(pkg, 2), 1);
  assert.equal(integer(version, 1), 2);
  assert.equal(integer(top, 13), 1);
  assert.match(string(top, 22), /^nonce=[A-Za-z0-9_-]+$/);
  assert.equal(integer(top, 25), 2);
  assert.equal(integer(m30, 1), 2);

  const purchase = new URL(calls[2].url);
  assert.equal(purchase.pathname, "/fdfe/purchase");
  assert.equal(purchase.searchParams.get("doc"), "com.arslan.vkdatingapp1");
  assert.equal(purchase.searchParams.get("ot"), "1");
  assert.equal(purchase.searchParams.get("vc"), "2");
  assert.equal(calls[2].init.method, "POST");
  assert.equal(calls[2].init.body, undefined);

  const delivery = new URL(calls[3].url);
  assert.equal(delivery.pathname, "/fdfe/delivery");
  assert.equal(delivery.searchParams.get("dtok"), "delivery-token");
  assert.equal(calls[3].init.method, "GET");

  assert.ok(relays.length >= 4);
  for (const relay of relays) {
    assert.notEqual(relay.headers["X-DFE-Encoded-Targets"], "stale");
    assert.ok(relay.headers["X-DFE-Encoded-Targets"].length > 500);
    assert.match(relay.headers["X-DFE-Phenotype"], /^H4sI/);
  }
});


function restrictedDetails() {
  // ResponseWrapper.payload.details.doc.availability.restriction = 2.
  return Uint8Array.from([10,8,18,6,34,4,74,2,40,2]);
}
function storefrontRuntime({ alternativeRestricted = false, sameSession = false } = {}) {
  const calls = [], detailsCalls = [];
  const primary = {authToken:"primary-test",gsfId:"1"};
  const alternate = sameSession ? primary : {authToken:"alternative-test",gsfId:"2"};
  let lastAuth;
  const empty = {versionCode:0,base:{url:"",cookies:[]},splits:[],additional:[]};
  const baseClient = {
    buildHeaders: auth => ({Authorization:"Bearer "+auth.authToken}),
    relayUrl: (url, headers) => { lastAuth = headers.Authorization; return url; },
    profileFor: () => ({}),
    details: async (packageName, arch, options) => {
      const auth = options.auth || primary;
      detailsCalls.push(auth.authToken);
      return {auth, app:{package:packageName,versionCode:2},raw:auth === primary || alternativeRestricted ? restrictedDetails() : new Uint8Array()};
    },
    parsePurchase: () => "",
    parseDelivery: raw => raw[0] === 2 ? {versionCode:2,base:{url:"https://play.googleapis.com/download/base.apk",cookies:[]},splits:[],additional:[]} : empty,
    search: async () => []
  };
  const window = {
    GooglePlayClient:baseClient,PlayTransport:{getApiOrigin:()=> "https://worker.example"},
    fetch: async (url, init={}) => {
      calls.push({url:String(url),auth:lastAuth,init});
      if (String(url).includes("/api/auth?mode=anonymous")) return Response.json(alternate);
      return new Response(Uint8Array.from([lastAuth === "Bearer alternative-test" && !alternativeRestricted ? 2 : 1]), {status:200});
    }
  };
  class MutationObserver { observe(){} }
  const context = vm.createContext({window,document:{documentElement:{},querySelectorAll:()=>[]},
    MutationObserver,sessionStorage:{getItem:()=>null,setItem:()=>{},removeItem:()=>{}},
    TextEncoder,TextDecoder,URL,URLSearchParams,Uint8Array,Response,crypto:webcrypto,btoa,console,Math,BigInt});
  context.globalThis = context;
  vm.runInContext(fs.readFileSync("js/runtime-fixes.js","utf8"),context);
  return {resolve:()=>window.GooglePlayClient.resolve("ru.aliexpress.buyer","arm64",{country:"RU"}),calls,detailsCalls};
}
test("regional refusal triggers a fresh alternative session for the selected country", async () => {
  const rt=storefrontRuntime();
  const result=await rt.resolve();
  assert.equal(result.delivery.base.name,"ru.aliexpress.buyer-2.apk");
  assert.deepEqual(rt.detailsCalls,["primary-test","alternative-test"]);
  assert.equal(rt.calls.length,3);
  assert.equal(rt.calls[1].init.headers["X-Play-Country"],"RU");
  assert.ok(rt.calls.every(call=>!call.url.includes("/purchase") && !call.url.includes("/acquire")));
});
test("both storefronts restricted: no purchase and an explicit diagnostic", async () => {
  const rt=storefrontRuntime({alternativeRestricted:true});
  await assert.rejects(rt.resolve(),error=>error.code==="PLAY_FALLBACK_FAILED" && error.message.includes("restriction=2"));
  assert.equal(rt.calls.length,3);
  assert.ok(rt.calls.every(call=>!call.url.includes("/purchase") && !call.url.includes("/acquire")));
});
test("same session is not retried as an alternative", async () => {
  const rt=storefrontRuntime({sameSession:true});
  await assert.rejects(rt.resolve(),/ту же сессию/);
  assert.equal(rt.calls.length,2);
});
