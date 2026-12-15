import assert from "node:assert/strict";
import { test } from "node:test";
import { parse } from "parse5";
import { assetsOutside, preparePage } from "../src/inject.js";

const injectSdk = (html, src) => preparePage(html, src).html;
const outsideOf = (html, root, page) =>
  assetsOutside(preparePage(html, "/sdk.js").loads, root, page);

test("the SDK script becomes the last child of body, and the one asking again for a refused sheet the first of head", () => {
  const out = injectSdk(
    '<!doctype html><html><head><link rel="stylesheet" href="a.css"></head><body><p>hi</p></body></html>',
    "/sdk.js",
  );
  assert.match(out, /<head><script>[^<]+<\/script><link rel="stylesheet" href="a.css"><\/head>/);
  assert.match(out, /<p>hi<\/p><script src="\/sdk.js"><\/script><\/body>/);
  assert.equal(out.match(/<script/g).length, 2);
});

test("a fragment with no body still gets one, and the script inside it", () => {
  const out = injectSdk("<h1>bare</h1>", "/sdk.js");
  assert.match(out, /<body><h1>bare<\/h1><script src="\/sdk.js"><\/script><\/body>/);
});

test("an unclosed comment or script in the artifact cannot swallow the injected tag", () => {
  for (const html of ["<body><p>x</p><!-- never closed", "<body><script>var a = '<"]) {
    const out = injectSdk(html, "/sdk.js");
    assert.match(out, /<script src="\/sdk.js"><\/script>/, html);
  }
});

test("the src attribute is serialised, never spliced", () => {
  const src = `/sdk.js"><script>alert(1)</script>`;
  const out = injectSdk("<body></body>", src);
  const scripts = [];
  const walk = (node) => {
    if (node.nodeName === "script") scripts.push(node);
    for (const child of node.childNodes ?? []) walk(child);
  };
  walk(parse(out));
  assert.equal(scripts.length, 2, "the hostile value produced no third element");
  assert.deepEqual(scripts[0].attrs, [], "the head's own script has no source to take");
  assert.equal(scripts[1].attrs.find((a) => a.name === "src").value, src);
});

test("the assets a page loads from above its root are named as the page wrote them, and nothing else", () => {
  const root = "/artifact/k/t/";
  const page = `${root}docs/plan.html`;
  const html = `<!doctype html><head>
<link rel="stylesheet" href="../../site.css">
<link rel="stylesheet" href="/abs.css">
<link rel="stylesheet" href="../in-root.css">
<link rel="canonical" href="../../canonical.html">
<link rel="icon" href="https://cdn.example/x.png">
<script src="../../app.js"></script>
</head><body>
<a href="../../away.html">a link is not a load</a>
<img src="data:image/png;base64,AAAA" srcset="../../a.png 1x, ok.png 2x">
<template><img src="../../tpl.png"></template>
<img src="../../${"x".repeat(200)}.png">
</body>`;
  assert.deepEqual(outsideOf(html, root, page), [
    "../../site.css",
    "/abs.css",
    "../../app.js",
    "../../a.png",
    "../../tpl.png",
  ]);
  // A <base> moves what every relative path resolves against, as it does for the browser.
  assert.deepEqual(
    outsideOf(`<base href="../../"><link rel="stylesheet" href="site.css">`, root, page),
    ["site.css"],
  );
});

test("a page with a <base> or a policy of its own gets the SDK ahead of both, deferred", () => {
  for (const tag of [
    '<base href="https://other.example/">',
    `<meta http-equiv="Content-Security-Policy" content="default-src 'none'">`,
  ]) {
    const out = injectSdk(`<head>${tag}</head><body><p>hi</p></body>`, "/sdk.js");
    assert.match(
      out,
      /<head><script>[^<]+<\/script><script src="\/sdk.js" defer=""><\/script><(base|meta) /,
    );
    assert.equal(out.match(/sdk\.js/g).length, 1);
  }
});
