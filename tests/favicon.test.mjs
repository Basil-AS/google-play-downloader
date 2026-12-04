import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
const page=readFileSync(new URL("../index.html",import.meta.url),"utf8");
test("Google Play uses the supplied ICO rather than the old SVG link",()=>{
 assert.match(page,/<link rel="icon" href="favicon\.ico\?v=20261204-2"/);
 assert.doesNotMatch(page,/<link[^>]+href="favicon\.svg/);
 const bytes=readFileSync(new URL("../favicon.ico",import.meta.url));
 assert.equal(bytes.readUInt16LE(0),0);
 assert.equal(bytes.readUInt16LE(2),1);
 assert.ok(bytes.readUInt16LE(4)>=1);
});
