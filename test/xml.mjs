// A small XML reader for the packaging templates (ADMX, ADML, plist, WiX,
// AppxManifest): elements, attributes, text and the five entities plus
// numeric references. Comments, the XML declaration and DOCTYPE are skipped.
// It throws on mismatched tags, so a test that parses a file also proves the
// file is well formed.

const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

function decode(text) {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, name) => {
    if (name[0] === "#") {
      const code =
        name[1] === "x" || name[1] === "X"
          ? Number.parseInt(name.slice(2), 16)
          : Number(name.slice(1));
      return String.fromCodePoint(code);
    }
    if (!(name in ENTITIES)) throw new Error(`unknown entity ${match}`);
    return ENTITIES[name];
  });
}

/** Parse a document into its root element: { name, attributes, children, text }. */
export function parseXml(source) {
  const root = { name: "#document", attributes: {}, children: [], text: "" };
  const stack = [root];
  const token =
    /<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<!DOCTYPE[^>]*>|<\/([^\s>]+)\s*>|<([^\s/>]+)((?:\s+[^\s=]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>|([^<]+)/g;
  let consumed = 0;
  for (const match of source.matchAll(token)) {
    if (match.index !== consumed) throw new Error(`unparsed XML at offset ${consumed}`);
    consumed = match.index + match[0].length;
    const [whole, close, open, rawAttributes, selfClosing, text] = match;
    const top = stack.at(-1);
    if (whole.startsWith("<!--") || whole.startsWith("<?") || whole.startsWith("<!DOCTYPE"))
      continue;
    if (close !== undefined) {
      if (top.name !== close) throw new Error(`</${close}> closes <${top.name}>`);
      stack.pop();
    } else if (open !== undefined) {
      const attributes = {};
      for (const attribute of rawAttributes.matchAll(/([^\s=]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) {
        attributes[attribute[1]] = decode(attribute[2] ?? attribute[3]);
      }
      const element = { name: open, attributes, children: [], text: "" };
      top.children.push(element);
      if (!selfClosing) stack.push(element);
    } else if (text !== undefined) {
      top.text += decode(text);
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
  switch (element.name) {
    case "plist":
      return plistValue(element.children[0]);
    case "dict": {
      const result = {};
      for (let index = 0; index < element.children.length; index += 2) {
        const key = element.children[index];
        if (key.name !== "key") throw new Error(`<dict> holds <${key.name}> where a <key> belongs`);
        result[key.text] = plistValue(element.children[index + 1]);
      }
      return result;
    }
    case "array":
      return element.children.map(plistValue);
    case "string":
      return element.text;
    case "integer":
      return Number.parseInt(element.text, 10);
    case "real":
      return Number(element.text);
    case "true":
      return true;
    case "false":
      return false;
    default:
      throw new Error(`unsupported plist element <${element.name}>`);
  }
}
