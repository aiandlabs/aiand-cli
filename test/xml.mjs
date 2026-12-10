// A small strict XML reader for the packaging templates (ADMX, ADML, plist,
// WiX, AppxManifest): elements, attributes, text and the five XML entities
// plus numeric character references. Comments, processing instructions and
// DOCTYPE are checked and skipped. Malformed XML throws so a test that parses
// a file also proves the file is well formed.

const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

function isValidXmlCodePoint(code) {
  return (
    code === 0x9 ||
    code === 0xa ||
    code === 0xd ||
    (code >= 0x20 && code <= 0xd7ff) ||
    (code >= 0xe000 && code <= 0xfffd) ||
    (code >= 0x10000 && code <= 0x10ffff)
  );
}

function decode(text) {
  return text.replace(/&([^;\s&]*)(;?)/g, (match, name, semi) => {
    if (semi !== ";" || name.length === 0) throw new Error(`malformed entity ${match}`);
    if (name[0] === "#") {
      const isHex = name[1] === "x" || name[1] === "X";
      const digits = isHex ? name.slice(2) : name.slice(1);
      if (digits.length === 0 || (isHex ? !/^[0-9a-fA-F]+$/.test(digits) : !/^\d+$/.test(digits))) {
        throw new Error(`invalid character reference ${match}`);
      }
      const code = Number.parseInt(digits, isHex ? 16 : 10);
      if (!isValidXmlCodePoint(code)) throw new Error(`invalid XML character ${match}`);
      return String.fromCodePoint(code);
    }
    if (!Object.hasOwn(ENTITIES, name)) throw new Error(`unknown entity ${match}`);
    return ENTITIES[name];
  });
}

const TOKEN =
  /<\?([A-Za-z_:][A-Za-z0-9_.:-]*)(?:\s([\s\S]*?))?\?>|<!DOCTYPE\s[^<>]*>|<\/([A-Za-z_:][A-Za-z0-9_.:-]*)\s*>|<([A-Za-z_:][A-Za-z0-9_.:-]*)((?:\s+[A-Za-z_:][A-Za-z0-9_.:-]*\s*=\s*(?:"[^"<]*"|'[^'<]*'))*)\s*(\/?)>|([^<]+)/y;
const ATTRIBUTE = /([A-Za-z_:][A-Za-z0-9_.:-]*)\s*=\s*(?:"([^"<]*)"|'([^'<]*)')/g;
const XML_DECL_VERSION = /^(?:\s*)version\s*=\s*(?:"1\.[01]"|'1\.[01]')/;

/** Parse a document into its root element: { name, attributes, children, text }. */
export function parseXml(source) {
  const root = { name: "#document", attributes: {}, children: [], text: "" };
  const stack = [root];
  let consumed = 0;
  let seenDoctype = false;

  while (consumed < source.length) {
    if (source.startsWith("<!--", consumed)) {
      const end = source.indexOf("-->", consumed + 4);
      if (end === -1) throw new Error(`unparsed XML at offset ${consumed}`);
      const comment = source.slice(consumed + 4, end);
      if (comment.includes("--") || comment.endsWith("-")) {
        throw new Error("malformed XML comment");
      }
      consumed = end + 3;
      continue;
    }

    TOKEN.lastIndex = consumed;
    const match = TOKEN.exec(source);
    if (!match || match.index !== consumed) throw new Error(`unparsed XML at offset ${consumed}`);
    consumed = match.index + match[0].length;
    const [whole, piTarget, piBody, close, open, rawAttributes, selfClosing, text] = match;
    const top = stack.at(-1);

    if (piTarget !== undefined) {
      if (piTarget.toLowerCase() === "xml") {
        if (piTarget !== "xml" || match.index !== 0 || !XML_DECL_VERSION.test(piBody ?? "")) {
          throw new Error("malformed or misplaced XML declaration");
        }
      }
      continue;
    }
    if (whole.startsWith("<!DOCTYPE")) {
      if (seenDoctype || stack.length !== 1 || root.children.length > 0) {
        throw new Error("misplaced or duplicate DOCTYPE declaration");
      }
      seenDoctype = true;
      continue;
    }
    if (close !== undefined) {
      if (top.name !== close) throw new Error(`</${close}> closes <${top.name}>`);
      stack.pop();
    } else if (open !== undefined) {
      const attributes = {};
      for (const attribute of rawAttributes.matchAll(ATTRIBUTE)) {
        const name = attribute[1];
        if (Object.hasOwn(attributes, name)) {
          throw new Error(`duplicate attribute ${name} on <${open}>`);
        }
        attributes[name] = decode(attribute[2] ?? attribute[3]);
      }
      const element = { name: open, attributes, children: [], text: "" };
      top.children.push(element);
      if (!selfClosing) stack.push(element);
    } else if (text !== undefined) {
      if (text.includes("]]>")) throw new Error("unexpected ]]> in XML text");
      const decoded = decode(text);
      if (stack.length === 1) {
        if (decoded.trim().length > 0) throw new Error("unexpected text outside root element");
      } else {
        top.text += decoded;
      }
    }
  }
  if (consumed !== source.length) throw new Error(`unparsed XML at offset ${consumed}`);
  if (stack.length !== 1) throw new Error(`<${stack.at(-1).name}> is never closed`);
  const elements = root.children;
  if (elements.length !== 1) throw new Error("an XML document has one root element");
  return elements[0];
}

/** Every descendant element named `name`, in document order. */
export function findAll(element, name) {
  const found = [];
  const visit = (node) => {
    for (const child of node.children) {
      if (child.name === name) found.push(child);
      visit(child);
    }
  };
  visit(element);
  return found;
}

export function child(element, name) {
  return element.children.find((candidate) => candidate.name === name);
}

/** A property list value as JavaScript: dict, array, string, integer, real, true, false. */
export function plistValue(element) {
  if (!element) throw new Error("missing plist value element");
  switch (element.name) {
    case "plist":
      if (element.children.length !== 1) throw new Error("<plist> must have one root value");
      return plistValue(element.children[0]);
    case "dict": {
      if (element.children.length % 2 !== 0) {
        throw new Error("<dict> must contain key/value pairs");
      }
      const result = {};
      for (let index = 0; index < element.children.length; index += 2) {
        const key = element.children[index];
        if (key.name !== "key") throw new Error(`<dict> holds <${key.name}> where a <key> belongs`);
        if (Object.hasOwn(result, key.text)) {
          throw new Error(`duplicate <key>${key.text}</key> in <dict>`);
        }
        result[key.text] = plistValue(element.children[index + 1]);
      }
      return result;
    }
    case "array":
      return element.children.map(plistValue);
    case "string":
      return element.text;
    case "integer": {
      const text = element.text.trim();
      if (!/^[+-]?\d+$/.test(text)) throw new Error(`invalid plist <integer>: ${element.text}`);
      return Number.parseInt(text, 10);
    }
    case "real": {
      const text = element.text.trim();
      const value = Number(text);
      if (text.length === 0 || !Number.isFinite(value)) {
        throw new Error(`invalid plist <real>: ${element.text}`);
      }
      return value;
    }
    case "true":
      if (element.children.length > 0 || element.text.trim().length > 0) {
        throw new Error("<true/> must be empty");
      }
      return true;
    case "false":
      if (element.children.length > 0 || element.text.trim().length > 0) {
        throw new Error("<false/> must be empty");
      }
      return false;
    default:
      throw new Error(`unsupported plist element <${element.name}>`);
  }
}
