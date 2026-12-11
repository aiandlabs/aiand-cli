import assert from "node:assert/strict";
import test from "node:test";
import { parseXml, plistValue } from "./xml.mjs";

test("parseXml parses well-formed XML, entities, comments, PIs and DOCTYPE", () => {
  const doc = parseXml(
    '<?xml version="1.0" encoding="utf-8"?>\n' +
      '<!DOCTYPE root PUBLIC "-//Test//EN" "http://example.com/root.dtd">\n' +
      "<!-- leading comment -->\n" +
      '<root xmlns:ns="urn:test" ns:attr="a &amp; b &#xF000;">\n' +
      "  <?if cond ?>\n" +
      "  <item id='1'>&lt;ok&gt; &quot;quoted&quot; &apos;single&apos; &#65;</item>\n" +
      "  <?endif?>\n" +
      "</root>\n",
  );
  assert.equal(doc.name, "root");
  assert.equal(doc.attributes["ns:attr"], "a & b \uF000");
  assert.equal(doc.children.length, 1);
  assert.equal(doc.children[0].attributes.id, "1");
  assert.equal(doc.children[0].text, "<ok> \"quoted\" 'single' A");
});

test("parseXml rejects unclosed, mismatched, extra, and missing root tags", () => {
  const invalid = [
    "",
    "   ",
    "<a>",
    "<a><b></a>",
    "<a></b>",
    "<a/></a>",
    "<a/><b/>",
    "</a>",
    "<a><b",
  ];
  for (const sample of invalid) {
    assert.throws(() => parseXml(sample), `expected throw for: ${sample}`);
  }
});

test("parseXml rejects malformed tags, attributes, duplicates, and stray <", () => {
  const invalid = [
    "<123/>",
    "<a!b/>",
    '<a x="1" x="2"/>',
    '<a x="1<2"/>',
    "<a x='1<2'/>",
    "<a x=1/>",
    '<a x="1"y="2"/>',
    '<a 1="x"/>',
    '<a x="1" / >',
    '<a /b="1"/>',
    '</a b="1">',
    "<a>1 < 2</a>",
  ];
  for (const sample of invalid) {
    assert.throws(() => parseXml(sample), `expected throw for: ${sample}`);
  }
});

test("parseXml rejects unescaped ampersands, unknown entities, and invalid character refs", () => {
  const invalid = [
    "<a>a & b</a>",
    "<a>a&b</a>",
    '<a x="a & b"/>',
    '<a x="a&b"/>',
    "<a>&foo;</a>",
    "<a>&toString;</a>",
    "<a>&&amp;</a>",
    "<a>&#;</a>",
    "<a>&#x;</a>",
    "<a>&#0;</a>",
    "<a>&#x0;</a>",
    "<a>&#x1;</a>",
    "<a>&#xD800;</a>",
    "<a>&#x110000;</a>",
  ];
  for (const sample of invalid) {
    assert.throws(() => parseXml(sample), `expected throw for: ${sample}`);
  }
});

test("parseXml rejects text outside root, stray ]]>, bad comments, and bad declarations", () => {
  const invalid = [
    "junk<a/>",
    "<a/>junk",
    "<a>foo]]>bar</a>",
    "<!-- a -- b --><a/>",
    "<!---><a/>",
    "<!-- unclosed<a/>",
    ' <?xml version="1.0"?><a/>',
    '<a/><?xml version="1.0"?>',
    '<?XML version="1.0"?><a/>',
    '<?xml version="2.0"?><a/>',
    "<!DOCTYPE a><!DOCTYPE b><a/>",
    "<a><!DOCTYPE b></a>",
  ];
  for (const sample of invalid) {
    assert.throws(() => parseXml(sample), `expected throw for: ${sample}`);
  }
});

test("plistValue validates plist structure and scalar types", () => {
  const parsed = plistValue(
    parseXml(
      "<plist><dict>" +
        "<key>s</key><string>hi</string>" +
        "<key>n</key><integer>-42</integer>" +
        "<key>r</key><real>1.5</real>" +
        "<key>t</key><true/>" +
        "<key>f</key><false/>" +
        "<key>a</key><array><string>x</string></array>" +
        "</dict></plist>",
    ),
  );
  assert.deepEqual(parsed, { s: "hi", n: -42, r: 1.5, t: true, f: false, a: ["x"] });

  for (const bad of [
    "<plist/>",
    "<plist><dict><key>onlyKey</key></dict></plist>",
    "<plist><dict><string>notKey</string><string>v</string></dict></plist>",
    "<plist><dict><key>dup</key><true/><key>dup</key><false/></dict></plist>",
    "<plist><integer>12abc</integer></plist>",
    "<plist><real>NaN</real></plist>",
    "<plist><true>unexpected</true></plist>",
    "<plist><false><string/></false></plist>",
  ]) {
    assert.throws(() => plistValue(parseXml(bad)), `expected throw for: ${bad}`);
  }
});
