#!/usr/bin/env node
// Builds the static bilingual site (site/index.html and site/ja/index.html)
// from site/src/template.html, site/src/i18n/{en,ja}.json, and the compiled
// agent registry (dist/agents/registry.js).
//
//   npm run build && node scripts/build-site.mjs          write site/index.html & site/ja/index.html
//   npm run build && node scripts/build-site.mjs --check  fail when committed HTML is stale
//
// test/site.test.mjs imports renderSite() to enforce freshness and registry
// coverage without mutating files.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { AGENTS } from "../dist/agents/registry.js";
import { sanitizeForTerminal } from "../dist/cli/output.js";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
export const SITE_DIR = join(ROOT, "site");
export const SITE_SRC_DIR = join(SITE_DIR, "src");
export const LOCALES = ["en", "ja"];

export const CANONICAL_INSTALL_COMMANDS = Object.freeze({
  unix: "curl -fsSL https://github.com/aiandlabs/aiand-cli/releases/latest/download/install.sh | bash",
  windows: "irm https://github.com/aiandlabs/aiand-cli/releases/latest/download/install.ps1 | iex",
  npm: "npm install -g @aiand/cli",
});

const ALLOWED_HTTPS_HOSTS = new Set([
  "code.aiand.com",
  "docs.aiand.com",
  "console.aiand.com",
  "api.aiand.com",
  "aiand.com",
  "github.com",
]);

const SAFE_RELATIVE_HREF = /^(?:\/(?![/\\])[^\s\\]*|\.\.?\/[^\s\\]*|#[a-zA-Z0-9._%-]*)$/;
const ALLOWED_BARE_ASSET_HREFS = new Set(["favicon.png"]);
const INVISIBLE_FORMAT_CHARS = /[\u061c\u200b\u200c\u200e\u200f\u2060\ufeff\u{e0000}-\u{e007f}]/gu;

const CANONICAL_AGENT_COMMANDS = Object.freeze(
  Object.fromEntries(AGENTS.map((agent) => [agent.id, `aiand ${agent.id}`])),
);

function cleanText(value) {
  return sanitizeForTerminal(String(value)).replace(INVISIBLE_FORMAT_CHARS, "");
}

function sanitizeStringsDeep(value) {
  if (typeof value === "string") return cleanText(value);
  if (Array.isArray(value)) return value.map(sanitizeStringsDeep);
  if (value !== null && typeof value === "object") {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = sanitizeStringsDeep(v);
    }
    return out;
  }
  return value;
}

export function safeInstallCommand(key, command) {
  const canonical = CANONICAL_INSTALL_COMMANDS[key];
  if (!canonical) return "";
  const clean = cleanText(command ?? "").trim();
  return clean === canonical ? clean : canonical;
}

export function safeAgentCommand(agentId, command) {
  const canonical = CANONICAL_AGENT_COMMANDS[agentId];
  if (!canonical) return "";
  const clean = cleanText(command ?? "").trim();
  return clean === canonical ? clean : canonical;
}

export function safeHref(value, fallback = "#") {
  const clean = cleanText(value ?? "").trim();
  if (!clean || /[\s\\]/.test(clean)) return fallback;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(clean)) {
    try {
      const parsed = new URL(clean);
      if (
        parsed.protocol === "https:" &&
        !parsed.username &&
        !parsed.password &&
        !parsed.port &&
        ALLOWED_HTTPS_HOSTS.has(parsed.hostname)
      ) {
        if (
          parsed.hostname === "github.com" &&
          parsed.pathname !== "/aiandlabs/aiand-cli" &&
          !parsed.pathname.startsWith("/aiandlabs/aiand-cli/")
        ) {
          return fallback;
        }
        return clean;
      }
    } catch {}
    return fallback;
  }
  if (ALLOWED_BARE_ASSET_HREFS.has(clean)) return clean;
  return SAFE_RELATIVE_HREF.test(clean) ? clean : fallback;
}

function escapeHtml(value) {
  return cleanText(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function renderInlineCode(text) {
  return escapeHtml(text).replace(/`([^`]+)`/g, "<code>$1</code>");
}

function safeJsonScript(value) {
  return JSON.stringify(sanitizeStringsDeep(value))
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e");
}

/** Collect every leaf and branch key path of a JSON object in sorted order. */
export function collectKeys(obj, prefix = "") {
  const keys = [];
  for (const key of Object.keys(obj).sort()) {
    const path = prefix ? `${prefix}.${key}` : key;
    const value = obj[key];
    if (value !== null && typeof value === "object" && !Array.isArray(value)) {
      keys.push(...collectKeys(value, path));
    } else {
      keys.push(path);
    }
  }
  return keys;
}

export function readLocale(locale) {
  if (typeof locale !== "string" || !LOCALES.includes(locale)) {
    throw new Error(`Unsupported locale: ${String(locale)}`);
  }
  const path = join(SITE_SRC_DIR, "i18n", `${locale}.json`);
  return JSON.parse(readFileSync(path, "utf8"));
}

function validateLocaleData(locale, data) {
  const registeredIds = AGENTS.map((agent) => agent.id);
  const configuredIds = Object.keys(data.agents ?? {});
  const missing = registeredIds.filter((id) => !configuredIds.includes(id));
  if (missing.length > 0) {
    throw new Error(
      `site/src/i18n/${locale}.json is missing registered agents: ${missing.join(", ")}`,
    );
  }
  const extra = configuredIds.filter((id) => !registeredIds.includes(id));
  if (extra.length > 0) {
    throw new Error(`site/src/i18n/${locale}.json lists unregistered agents: ${extra.join(", ")}`);
  }
}

function renderLangSwitcher(data) {
  const altHref = safeHref(data.altHref, "/");
  if (data.lang === "en") {
    return [
      `<span class="lang-item lang-current" aria-current="page">${escapeHtml(data.nav.enLabel)}</span>`,
      `<a class="lang-item lang-link" href="${escapeHtml(altHref)}" hreflang="ja" data-lang-switch="ja">${escapeHtml(data.nav.jaLabel)}</a>`,
    ].join("\n            ");
  }
  return [
    `<a class="lang-item lang-link" href="${escapeHtml(altHref)}" hreflang="en" data-lang-switch="en">${escapeHtml(data.nav.enLabel)}</a>`,
    `<span class="lang-item lang-current" aria-current="page">${escapeHtml(data.nav.jaLabel)}</span>`,
  ].join("\n            ");
}

function renderAgentTabs(data) {
  return AGENTS.map((agent, index) => {
    const selected = index === 0;
    const tagHtml = agent.configOnly
      ? `<span class="tab-tag">${escapeHtml(data.agentsSection.desktopBadge)}</span>`
      : "";
    return [
      `<button type="button" class="tab" role="tab"`,
      ` id="tab-agent-${escapeHtml(agent.id)}"`,
      ` aria-selected="${selected ? "true" : "false"}"`,
      ` aria-controls="panel-agent-${escapeHtml(agent.id)}"`,
      ` tabindex="${selected ? "0" : "-1"}"`,
      ` data-agent-id="${escapeHtml(agent.id)}">`,
      `<span>${escapeHtml(agent.label)}</span>`,
      tagHtml ? ` ${tagHtml}` : "",
      `</button>`,
    ].join("");
  }).join("\n            ");
}

function renderAgentPanels(data) {
  return AGENTS.map((agent, index) => {
    const entry = data.agents[agent.id];
    const hiddenAttr = index === 0 ? "" : " hidden";
    const aliases = agent.aliases ?? [];
    const aliasHtml =
      aliases.length > 0
        ? `<span class="agent-aliases">${escapeHtml(data.agentsSection.aliasLabel)}: ${aliases.map((alias) => `<code>aiand ${escapeHtml(alias)}</code>`).join(", ")}</span>`
        : "";
    const badgeClass = agent.configOnly ? "badge badge-accent" : "badge";
    const desktopNoteHtml = agent.configOnly
      ? `\n                <p class="agent-desktop-note">${escapeHtml(data.agentsSection.desktopNote)}</p>`
      : "";
    const guideUrl = safeHref(
      `${safeHref(data.agentsDocBase)}#${encodeURIComponent(entry.docSlug)}`,
    );
    const docsAgentsHref = safeHref(data.docsAgentsHref);
    const agentCommand = safeAgentCommand(agent.id, entry.command);
    const cmdId = `cmd-agent-${agent.id}`;

    return [
      `<div id="panel-agent-${escapeHtml(agent.id)}" class="panel-card agent-panel" role="tabpanel" aria-labelledby="tab-agent-${escapeHtml(agent.id)}"${hiddenAttr}>`,
      `  <div class="agent-header">`,
      `    <div class="agent-title-group">`,
      `      <h3 class="agent-name">${escapeHtml(agent.label)}</h3>`,
      `      <span class="${badgeClass}">${escapeHtml(entry.badge)}</span>`,
      `    </div>`,
      aliasHtml ? `    ${aliasHtml}` : "",
      `  </div>`,
      `  <div class="cmd">`,
      `    <div class="cmd-text"><span class="prompt" aria-hidden="true">$</span><code id="${escapeHtml(cmdId)}">${escapeHtml(agentCommand)}</code></div>`,
      `    <button type="button" class="copy" data-target="${escapeHtml(cmdId)}">${escapeHtml(data.ui.copy)}</button>`,
      `  </div>`,
      `  <div class="agent-meta">`,
      `    <p class="agent-writes inline-code"><strong>${renderInlineCode(data.agentsSection.writesLabel)}:</strong> ${escapeHtml(entry.writes)}</p>${desktopNoteHtml}`,
      `  </div>`,
      `  <div class="agent-links">`,
      `    <a href="${escapeHtml(guideUrl)}">${escapeHtml(data.agentsSection.guideLink)} &rarr;</a>`,
      `    <a href="${escapeHtml(docsAgentsHref)}">${escapeHtml(data.agentsSection.cliDocsLink)} &rarr;</a>`,
      `  </div>`,
      `</div>`,
    ]
      .filter(Boolean)
      .join("\n            ");
  }).join("\n            ");
}

function renderInstallTabs(data) {
  const keys = ["unix", "windows", "npm", "enterprise"];
  return keys
    .map((key, index) => {
      const tab = data.install.tabs[key];
      const selected = index === 0;
      const safeCmd = key in CANONICAL_INSTALL_COMMANDS ? safeInstallCommand(key, tab.command) : "";
      const cmdAttr = safeCmd ? ` data-install-cmd="${escapeHtml(safeCmd)}"` : "";
      return [
        `<button type="button" class="tab" role="tab"`,
        ` id="tab-install-${key}"`,
        ` aria-selected="${selected ? "true" : "false"}"`,
        ` aria-controls="panel-install-${key}"`,
        ` tabindex="${selected ? "0" : "-1"}"`,
        ` data-install-key="${key}"${cmdAttr}>`,
        `${escapeHtml(tab.label)}`,
        `</button>`,
      ].join("");
    })
    .join("\n            ");
}

function renderInstallPanels(data) {
  const commandTabs = ["unix", "windows", "npm"].map((key, index) => {
    const tab = data.install.tabs[key];
    const safeCmd = safeInstallCommand(key, tab.command);
    const hiddenAttr = index === 0 ? "" : " hidden";
    const cmdId = `cmd-install-${key}`;
    return [
      `<div id="panel-install-${key}" class="panel-card install-panel" role="tabpanel" aria-labelledby="tab-install-${key}"${hiddenAttr}>`,
      `  <div class="cmd">`,
      `    <div class="cmd-text"><span class="prompt" aria-hidden="true">$</span><code id="${cmdId}">${escapeHtml(safeCmd)}</code></div>`,
      `    <button type="button" class="copy" data-target="${cmdId}">${escapeHtml(data.ui.copy)}</button>`,
      `  </div>`,
      `  <p class="install-note">${escapeHtml(tab.note)}</p>`,
      `</div>`,
    ].join("\n            ");
  });

  const ent = data.install.tabs.enterprise;
  const enterprisePanel = [
    `<div id="panel-install-enterprise" class="panel-card install-panel" role="tabpanel" aria-labelledby="tab-install-enterprise" hidden>`,
    `  <p class="install-note" style="margin-top: 0; color: var(--fg);">${escapeHtml(ent.summary)}</p>`,
    `  <div class="enterprise-links">`,
    `    <a href="${escapeHtml(safeHref(data.installAdminDocHref))}">${escapeHtml(ent.installGuideLink)} &rarr;</a>`,
    `    <a href="${escapeHtml(safeHref(data.deployAdminDocHref))}">${escapeHtml(ent.deployGuideLink)} &rarr;</a>`,
    `    <a href="${escapeHtml(safeHref(data.releasesHref))}">${escapeHtml(ent.releasesLink)} &rarr;</a>`,
    `  </div>`,
    `</div>`,
  ].join("\n            ");

  return [...commandTabs, enterprisePanel].join("\n            ");
}

function visualWidth(str) {
  let width = 0;
  for (const ch of str) {
    width += ch.codePointAt(0) > 0x7f ? 2 : 1;
  }
  return width;
}

function padVisual(str, targetWidth) {
  const pad = Math.max(2, targetWidth - visualWidth(str));
  return `${str}${" ".repeat(pad)}`;
}

function renderPolicyStatus(data) {
  const r = data.policy.statusRows;
  const targetWidth = data.lang === "ja" ? 14 : 11;
  const row = (label, value) => `${escapeHtml(padVisual(label, targetWidth))}${value}`;
  return [
    `<span class="p">$ </span>${escapeHtml(data.policy.statusCommand)}`,
    row(r.agent, "claude"),
    row(r.installed, "/usr/local/bin/claude"),
    row(r.state, `<span class="ok">${escapeHtml(r.stateValue)}</span>`),
    row(r.model, "meta/muse-spark-open"),
    row(r.policy, `<span class="warn">${escapeHtml(r.policyValue)}</span>`),
    `  primary    meta/muse-spark-open  <span class="ok">${escapeHtml(r.allowed)}</span>`,
    `  fast       moonshotai/kimi-k3    <span class="bad">${escapeHtml(r.blocked)}</span>`,
    `  subagent   meta/muse-spark-open  <span class="ok">${escapeHtml(r.allowed)}</span>`,
    `  auto-mode  meta/muse-spark-open  <span class="ok">${escapeHtml(r.allowed)}</span>`,
  ].join("\n");
}

function renderPolicyDrift(data) {
  const p = data.policy;
  return [
    `<span class="p">$ </span>${escapeHtml(p.driftCommand)}`,
    `<span class="warn">${escapeHtml(p.driftWarning)}</span>`,
    escapeHtml(p.driftBlocked),
    "",
    `<span class="accent">${escapeHtml(p.driftQuestion)}</span>`,
    `<span class="ok">${escapeHtml(p.driftOpt1)}</span>`,
    `<span class="dim">${escapeHtml(p.driftOpt2)}</span>`,
    `<span class="dim">${escapeHtml(p.driftOpt3)}</span>`,
    `<span class="dim">${escapeHtml(p.driftOpt4)}</span>`,
  ].join("\n");
}

function colorizeStatusLines(command, linesText) {
  const formatted = linesText.split("\n").map((line) => {
    const escaped = escapeHtml(line);
    if (line.includes("✓ ")) {
      return escaped.replace(/(✓ .*)$/, '<span class="ok">$1</span>');
    }
    if (/\b(on|verified)$/.test(line) || line.endsWith("有効") || line.endsWith("確認済み")) {
      return escaped.replace(/(\S+)$/, '<span class="ok">$1</span>');
    }
    return escaped;
  });
  return [`<span class="p">$ </span>${escapeHtml(command)}`, ...formatted].join("\n");
}

function renderEnterpriseCards(data) {
  const cards = [
    { key: "packages", href: safeHref(data.deployAdminDocHref) },
    { key: "mdm", href: safeHref(data.policyTemplatesHref) },
    { key: "egress", href: safeHref(data.egressJsonHref) },
    { key: "proxy", href: safeHref(data.networkAdminDocHref) },
    { key: "offline", href: safeHref(data.installAdminDocHref) },
    { key: "metaharness", href: safeHref(data.policyDocHref) },
  ];
  return cards
    .map(({ key, href }) => {
      const card = data.enterprise.cards[key];
      return [
        `<article class="card">`,
        `  <div>`,
        `    <h3>${escapeHtml(card.title)}</h3>`,
        `    <p>${escapeHtml(card.body)}</p>`,
        `  </div>`,
        `  <a class="card-link" href="${escapeHtml(href)}">${escapeHtml(card.linkText)} &rarr;</a>`,
        `</article>`,
      ].join("\n            ");
    })
    .join("\n            ");
}

function buildSiteConfig(data) {
  const agents = {};
  const agentAliases = {};
  for (const agent of AGENTS) {
    const entry = data.agents[agent.id];
    agents[agent.id] = {
      command: safeAgentCommand(agent.id, entry.command),
      quickstartTitle: entry.quickstartTitle,
    };
    agentAliases[agent.id] = agent.id;
    for (const alias of agent.aliases ?? []) {
      agentAliases[alias.toLowerCase()] = agent.id;
    }
  }
  return {
    lang: data.lang,
    ui: data.ui,
    a11y: {
      copySuccess: data.a11y.copySuccess,
      copyError: data.a11y.copyError,
      copyRetry: data.a11y.copyRetry,
    },
    agents,
    agentAliases,
  };
}

export function renderLocale(locale) {
  const template = readFileSync(join(SITE_SRC_DIR, "template.html"), "utf8");
  const data = readLocale(locale);
  validateLocaleData(locale, data);

  const firstAgent = AGENTS[0];
  const firstAgentEntry = data.agents[firstAgent.id];
  const canonicalFallback =
    locale === "ja" ? "https://code.aiand.com/ja/" : "https://code.aiand.com/";

  const textVars = {
    lang: data.lang,
    metaTitle: data.meta.title,
    metaDescription: data.meta.description,
    canonicalUrl: safeHref(data.canonicalUrl, canonicalFallback),
    ogLocale: data.ogLocale,
    ogLocaleAlternate: data.ogLocaleAlternate,
    ogTitle: data.meta.ogTitle,
    ogDescription: data.meta.ogDescription,
    faviconHref: safeHref(data.faviconHref, locale === "ja" ? "../favicon.png" : "favicon.png"),
    skipToContent: data.a11y.skipToContent,
    homeHref: safeHref(data.homeHref, locale === "ja" ? "/ja/" : "/"),
    primaryNavLabel: data.a11y.primaryNav,
    languageSwitcherLabel: data.a11y.languageSwitcher,
    docsHref: safeHref(data.docsHref),
    navDocs: data.nav.docs,
    navGithub: data.nav.github,
    heroEyebrow: data.hero.eyebrow,
    heroTitle: data.hero.title,
    heroLead: data.hero.lead,
    heroTerminalTitle: data.hero.terminalTitle,
    heroTermInstallNote: data.hero.termInstallNote,
    heroTermLoginNote: data.hero.termLoginNote,
    heroTermLaunchNote: data.hero.termLaunchNote,
    agentsHeading: data.agentsSection.heading,
    agentTablistLabel: data.a11y.agentTablist,
    installHeading: data.install.heading,
    installLead: data.install.lead,
    installTablistLabel: data.a11y.installTablist,
    stepsHeading: data.install.stepsHeading,
    step1Label: data.install.step1Label,
    step1Cta: data.install.step1Cta,
    step2Label: data.install.step2Label,
    step2Tip: data.install.step2Tip,
    step2Cta: data.install.step2Cta,
    step3Label: data.install.step3Label,
    step3EnterpriseText: data.install.step3EnterpriseText,
    step3EnterpriseCta: data.install.step3EnterpriseCta,
    deployAdminDocHref: safeHref(data.deployAdminDocHref),
    step4Label: data.install.step4Label,
    step4UnixNote: data.install.step4UnixNote,
    defaultInstallCommand: safeInstallCommand("unix", data.install.tabs.unix.command),
    step5InitialLabel: firstAgentEntry.quickstartTitle,
    step5InitialCommand: safeAgentCommand(firstAgent.id, firstAgentEntry.command),
    uiCopy: data.ui.copy,
    policyHeading: data.policy.heading,
    policyLead: data.policy.lead,
    policyStatusTitle: data.policy.statusTitle,
    policyDriftTitle: data.policy.driftTitle,
    policyDetailsSummary: data.policy.detailsSummary,
    policyDetailsBody: data.policy.detailsBody,
    policyDocHref: safeHref(data.policyDocHref),
    policyDocLink: data.policy.docLink,
    japaneseHeading: data.japanese.heading,
    japaneseEnTitle: data.japanese.enTitle,
    japaneseJaTitle: data.japanese.jaTitle,
    languageDocHref: safeHref(data.languageDocHref),
    japaneseDocLink: data.japanese.docLink,
    enterpriseHeading: data.enterprise.heading,
    enterpriseLead: data.enterprise.lead,
    trustHeading: data.trust.heading,
    trustLead: data.trust.lead,
    trustOpenSourceBadge: data.trust.openSourceBadge,
    trustZeroDepsBadge: data.trust.zeroDepsBadge,
    securityDocHref: safeHref(data.securityDocHref),
    trustSecurityLink: data.trust.securityLink,
    supportDocHref: safeHref(data.supportDocHref),
    trustSupportLink: data.trust.supportLink,
    governanceDocHref: safeHref(data.governanceDocHref),
    trustGovernanceLink: data.trust.governanceLink,
    licenseHref: safeHref(data.licenseHref),
    trustLicenseLink: data.trust.licenseLink,
    footerConsole: data.footer.console,
    footerDocs: data.footer.docs,
    footerGithub: data.footer.github,
    footerHome: data.footer.home,
    footerCopyright: data.footer.copyright,
  };

  for (const [key, val] of Object.entries(textVars)) {
    if (typeof val !== "string") {
      throw new Error(
        `Missing or non-string text template value for "${key}" in locale "${locale}"`,
      );
    }
  }

  const rawVars = {
    langSwitcherHtml: renderLangSwitcher(data),
    agentsLeadHtml: renderInlineCode(data.agentsSection.lead),
    agentTabsHtml: renderAgentTabs(data),
    agentPanelsHtml: renderAgentPanels(data),
    installTabsHtml: renderInstallTabs(data),
    installPanelsHtml: renderInstallPanels(data),
    policyStatusHtml: renderPolicyStatus(data),
    policyDriftHtml: renderPolicyDrift(data),
    policySyncNoteHtml: renderInlineCode(data.policy.syncNote),
    japaneseLeadHtml: renderInlineCode(data.japanese.lead),
    japaneseEnHtml: colorizeStatusLines(data.japanese.enCommand, data.japanese.enLines),
    japaneseJaHtml: colorizeStatusLines(data.japanese.jaCommand, data.japanese.jaLines),
    japaneseMdmNoteHtml: renderInlineCode(data.japanese.mdmNote),
    enterpriseCardsHtml: renderEnterpriseCards(data),
  };

  return template
    .replace('<html lang="en">', `<html lang="${escapeHtml(data.lang)}">`)
    .replace(
      /\{"__site_config__": true\}|\{\{\{([a-zA-Z0-9_]+)\}\}\}|\{\{([a-zA-Z0-9_]+)\}\}/g,
      (match, rawKey, textKey) => {
        if (match === '{"__site_config__": true}') {
          return safeJsonScript(buildSiteConfig(data));
        }
        if (rawKey !== undefined) {
          if (!(rawKey in rawVars)) throw new Error(`Unknown raw template slot: {{{${rawKey}}}}`);
          return rawVars[rawKey];
        }
        if (!(textKey in textVars)) throw new Error(`Unknown text template slot: {{${textKey}}}`);
        return escapeHtml(textVars[textKey]);
      },
    );
}

/** Render every generated site file, relative to site/, with its contents. */
export function renderSite() {
  const enKeys = collectKeys(readLocale("en"));
  const jaKeys = collectKeys(readLocale("ja"));
  if (enKeys.join("\n") !== jaKeys.join("\n")) {
    throw new Error("site/src/i18n/en.json and ja.json do not have identical keys");
  }
  return {
    "index.html": renderLocale("en"),
    "ja/index.html": renderLocale("ja"),
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const check = process.argv.includes("--check");
    const stale = [];
    for (const [relativePath, contents] of Object.entries(renderSite())) {
      const target = join(SITE_DIR, relativePath);
      if (check) {
        let current = null;
        try {
          current = readFileSync(target, "utf8");
        } catch {}
        if (current !== contents) stale.push(relativePath);
      } else {
        mkdirSync(dirname(target), { recursive: true });
        writeFileSync(target, contents, "utf8");
      }
    }
    if (stale.length > 0) {
      throw new Error(
        `stale: ${stale.join(", ")}. Run npm run build && node scripts/build-site.mjs.`,
      );
    }
  } catch (error) {
    console.error(`build-site: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
