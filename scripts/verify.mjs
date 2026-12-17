#!/usr/bin/env node
/**
 * Orbit Status verification script.
 *
 * Dependency-free, offline, deterministic checks for the dashboard structure and
 * the requested overall service-status badge. The script only reads files and
 * never modifies the project.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const PHRASE = 'All systems operational';
const SERVICE_NAMES = [
  'API Gateway',
  'Authentication',
  'Database',
  'File Storage',
  'Background Workers',
];
const VOID_TAGS = new Set([
  'area',
  'base',
  'br',
  'col',
  'embed',
  'hr',
  'img',
  'input',
  'link',
  'meta',
  'param',
  'source',
  'track',
  'wbr',
]);
const RAW_TEXT_TAGS = new Set(['script', 'style', 'template', 'noscript']);

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const htmlPath = path.join(projectRoot, 'index.html');
const cssPath = path.join(projectRoot, 'styles.css');

function normalize(value) {
  return value.replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim();
}

function decodeEntities(value) {
  return value
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'");
}

function parseAttributes(source) {
  const attrs = Object.create(null);
  const pattern = /([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  let match;
  while ((match = pattern.exec(source)) !== null) {
    const name = match[1].toLowerCase();
    const value = match[2] ?? match[3] ?? match[4] ?? '';
    if (!(name in attrs)) attrs[name] = value;
  }
  return attrs;
}

function findTagEnd(html, start) {
  let quote = null;
  for (let index = start; index < html.length; index += 1) {
    const char = html[index];
    if (quote) {
      if (char === quote) quote = null;
    } else if (char === '"' || char === "'") {
      quote = char;
    } else if (char === '>') {
      return index;
    }
  }
  return -1;
}

function parseHtml(html) {
  const withoutComments = html.replace(/<!--[\s\S]*?-->/g, '');
  const documentNode = { tag: '#document', attrs: Object.create(null), children: [], parent: null };
  const stack = [documentNode];
  let index = 0;

  const addText = (raw) => {
    if (!raw) return;
    stack[stack.length - 1].children.push({
      tag: '#text',
      text: decodeEntities(raw),
      parent: stack[stack.length - 1],
    });
  };

  while (index < withoutComments.length) {
    const open = withoutComments.indexOf('<', index);
    if (open === -1) {
      addText(withoutComments.slice(index));
      break;
    }
    if (open > index) addText(withoutComments.slice(index, open));
    if (withoutComments.startsWith('<!', open) || withoutComments.startsWith('<?', open)) {
      const end = withoutComments.indexOf('>', open);
      index = end === -1 ? withoutComments.length : end + 1;
      continue;
    }
    const end = findTagEnd(withoutComments, open + 1);
    if (end === -1) {
      addText(withoutComments.slice(open));
      break;
    }
    const raw = withoutComments.slice(open + 1, end);
    if (raw.startsWith('/')) {
      const closing = raw.slice(1).trim().toLowerCase();
      for (let stackIndex = stack.length - 1; stackIndex > 0; stackIndex -= 1) {
        if (stack[stackIndex].tag === closing) {
          stack.length = stackIndex;
          break;
        }
      }
      index = end + 1;
      continue;
    }
    const nameMatch = /^\s*([a-zA-Z0-9:-]+)/.exec(raw);
    if (!nameMatch) {
      index = end + 1;
      continue;
    }
    const tag = nameMatch[1].toLowerCase();
    const attrSource = raw.slice(nameMatch[0].length);
    const attrs = parseAttributes(attrSource.replace(/\/\s*$/, ''));
    const selfClosing = /\/\s*$/.test(attrSource) || VOID_TAGS.has(tag);
    const parent = stack[stack.length - 1];
    const node = { tag, attrs, children: [], parent };
    parent.children.push(node);
    index = end + 1;

    if (RAW_TEXT_TAGS.has(tag) && !selfClosing) {
      const closePattern = new RegExp(`</\\s*${tag}\\s*>`, 'i');
      const remaining = withoutComments.slice(index);
      const closeMatch = closePattern.exec(remaining);
      index = closeMatch ? index + closeMatch.index + closeMatch[0].length : withoutComments.length;
      continue;
    }
    if (!selfClosing) stack.push(node);
  }
  return documentNode;
}

function classTokens(node) {
  return (node.attrs?.class ?? '').split(/\s+/).filter(Boolean);
}

function isVisuallyHidden(node) {
  for (let current = node; current && current.tag !== '#document'; current = current.parent) {
    if (current.tag === '#text') continue;
    if ('hidden' in current.attrs) return true;
    if (RAW_TEXT_TAGS.has(current.tag)) return true;
    if (/display\s*:\s*none|visibility\s*:\s*hidden/i.test(current.attrs.style ?? '')) return true;
    if (classTokens(current).some((token) => /^(hidden|sr-only|visually-hidden)$/i.test(token))) {
      return true;
    }
  }
  return false;
}

function isTextHidden(node) {
  if (isVisuallyHidden(node)) return true;
  for (let current = node; current && current.tag !== '#document'; current = current.parent) {
    if (current.tag !== '#text' && (current.attrs['aria-hidden'] ?? '').toLowerCase() === 'true') {
      return true;
    }
  }
  return false;
}

function visibleText(node) {
  if (node.tag === '#text') return isTextHidden(node) ? '' : node.text;
  if (isTextHidden(node)) return '';
  return normalize(node.children.map(visibleText).filter(Boolean).join(' '));
}

function descendants(node, out = []) {
  for (const child of node.children ?? []) {
    if (child.tag === '#text') continue;
    out.push(child);
    descendants(child, out);
  }
  return out;
}

function closest(node, predicate) {
  for (let current = node; current && current.tag !== '#document'; current = current.parent) {
    if (predicate(current)) return current;
  }
  return null;
}

function containsTag(node, tag) {
  return descendants(node).some((entry) => entry.tag === tag);
}

function depthOf(node) {
  let depth = 0;
  for (let current = node; current && current.tag !== '#document'; current = current.parent) depth += 1;
  return depth;
}

function parseCssRules(css) {
  const clean = css.replace(/\/\*[\s\S]*?\*\//g, '');
  const rules = [];
  function walk(source) {
    let index = 0;
    while (index < source.length) {
      const open = source.indexOf('{', index);
      if (open === -1) break;
      const selector = source.slice(index, open).trim();
      let depth = 1;
      let cursor = open + 1;
      while (cursor < source.length && depth > 0) {
        if (source[cursor] === '{') depth += 1;
        else if (source[cursor] === '}') depth -= 1;
        cursor += 1;
      }
      const body = source.slice(open + 1, cursor - 1);
      if (selector.startsWith('@')) {
        if (/^@(media|supports|layer)\b/i.test(selector)) walk(body);
      } else if (selector) {
        rules.push({ selector, body });
      }
      index = cursor;
    }
  }
  walk(clean);
  return rules;
}

function escapeRegex(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function selectorMatchesNode(selector, node) {
  for (const token of classTokens(node)) {
    if (new RegExp(`\\.${escapeRegex(token)}(?![A-Za-z0-9_-])`).test(selector)) return true;
  }
  const id = node.attrs?.id;
  if (id && new RegExp(`#${escapeRegex(id)}(?![A-Za-z0-9_-])`).test(selector)) return true;
  const role = node.attrs?.role;
  if (role && new RegExp(`\\[role\\s*=\\s*["']?${escapeRegex(role)}["']?\\]`, 'i').test(selector)) {
    return true;
  }
  if ('aria-live' in (node.attrs ?? {}) && /\[aria-live(?:\s*[~|^$*]?=\s*["']?[^"'\]]+["']?)?\]/i.test(selector)) {
    return true;
  }
  return false;
}

function stylesForNode(rules, node) {
  const matched = rules
    .filter(
      (rule) =>
        selectorMatchesNode(rule.selector, node) &&
        !/::?(?:before|after)(?![A-Za-z0-9_-])/i.test(rule.selector),
    )
    .map((rule) => rule.body)
    .join('\n');
  return `${matched}\n${node.attrs?.style ?? ''}`;
}

function hasDeclaration(style, propertyPattern) {
  return new RegExp(`(?:^|[;\\s])${propertyPattern}\\s*:`, 'i').test(style);
}

function countStyleProperties(style) {
  const properties = new Set();
  for (const match of style.matchAll(/(?:^|[;\s])([a-z-]+)\s*:/gi)) {
    properties.add(match[1].toLowerCase());
  }
  return properties;
}

function lastDeclaration(style, properties) {
  let value = null;
  for (const property of properties) {
    const pattern = new RegExp(`(?:^|[;\\s])${escapeRegex(property)}\\s*:\\s*([^;]+)`, 'gi');
    for (const match of style.matchAll(pattern)) {
      value = match[1].trim();
    }
  }
  return value;
}

function hasHiddenDeclaration(style) {
  return (
    /(?:^|[;\s])display\s*:\s*none\b/i.test(style) ||
    /(?:^|[;\s])visibility\s*:\s*hidden\b/i.test(style) ||
    /(?:^|[;\s])opacity\s*:\s*0+(?:\.0+)?\s*(?:!important\s*)?(?:;|$)/i.test(style)
  );
}

function hasVisibleLength(value) {
  if (!value) return false;
  const normalized = value.replace(/!important\s*$/i, '').trim();
  return (
    normalized.length > 0 &&
    !/^0(?:[a-z%]+)?$/i.test(normalized) &&
    !/^(auto|initial|unset|none)$/i.test(normalized)
  );
}

function findPseudoIndicator(cssRules, badge) {
  const nodes = [badge, ...descendants(badge)];
  const invalidReasons = [];
  for (const kind of ['before', 'after']) {
    const pseudoPattern = new RegExp(`::?${kind}(?![A-Za-z0-9_-])`, 'i');
    const bodies = [];
    for (const node of nodes) {
      for (const rule of cssRules) {
        if (pseudoPattern.test(rule.selector) && selectorMatchesNode(rule.selector, node)) {
          bodies.push(rule.body);
        }
      }
    }
    if (bodies.length === 0) continue;
    const style = bodies.join('\n');
    const content = lastDeclaration(style, ['content']);
    if (content === null || content.length === 0 || /^(none|normal)$/i.test(content)) {
      invalidReasons.push(`::${kind} has no rendered content (missing or invalid content)`);
      continue;
    }
    if (hasHiddenDeclaration(style)) {
      invalidReasons.push(`::${kind} is hidden (display:none, visibility:hidden, or opacity:0)`);
      continue;
    }
    const background = lastDeclaration(style, ['background-color', 'background']);
    if (!background || /^(none|transparent)$/i.test(background)) {
      invalidReasons.push(`::${kind} has no visible background styling`);
      continue;
    }
    const width = lastDeclaration(style, ['width', 'inline-size']);
    const height = lastDeclaration(style, ['height', 'block-size']);
    if (!hasVisibleLength(width) || !hasVisibleLength(height)) {
      invalidReasons.push(`::${kind} has no visible dimensions (width/height)`);
      continue;
    }
    const radius = lastDeclaration(style, ['border-radius']);
    if (!radius) {
      invalidReasons.push(`::${kind} is missing indicator shape styling (border-radius)`);
      continue;
    }
    return { present: true, valid: true, kind, reason: null };
  }
  return {
    present: invalidReasons.length > 0,
    valid: false,
    kind: null,
    reason: invalidReasons[0] ?? null,
  };
}

function hasStatusSemantics(node) {
  const identity = `${node.attrs.id ?? ''} ${classTokens(node).join(' ')}`;
  return (
    (node.attrs.role ?? '').toLowerCase() === 'status' ||
    'aria-live' in node.attrs ||
    /status|badge|health|operational|overall/i.test(identity)
  );
}

function isBadgeStyled(cssRules, node) {
  const style = stylesForNode(cssRules, node);
  return (
    hasDeclaration(style, 'background(?:-color)?') &&
    countStyleProperties(style).size >= 3 &&
    !hasHiddenDeclaration(style)
  );
}

function findDomIndicator(cssRules, badge) {
  const node = descendants(badge).find((entry) => {
    if (isVisuallyHidden(entry)) return false;
    if (visibleText(entry).length > 0) return false;
    const identity = `${entry.attrs.id ?? ''} ${classTokens(entry).join(' ')}`;
    return (
      entry.tag === 'svg' ||
      (entry.attrs['aria-hidden'] ?? '').toLowerCase() === 'true' ||
      /dot|indicator|pulse|marker|signal/i.test(identity)
    );
  });
  if (!node) return { present: false, valid: false, node: null, reason: null };
  const style = stylesForNode(cssRules, node);
  if (hasHiddenDeclaration(style)) {
    return {
      present: true,
      valid: false,
      node,
      reason: 'hidden (display:none, visibility:hidden, or opacity:0)',
    };
  }
  const background = lastDeclaration(style, ['background-color', 'background']);
  if (!background || /^(none|transparent)$/i.test(background)) {
    return { present: true, valid: false, node, reason: 'no visible background styling' };
  }
  const width = lastDeclaration(style, ['width', 'inline-size']);
  const height = lastDeclaration(style, ['height', 'block-size']);
  if (
    (width !== null && !hasVisibleLength(width)) ||
    (height !== null && !hasVisibleLength(height))
  ) {
    return { present: true, valid: false, node, reason: 'explicit zero or invalid dimensions' };
  }
  const hasRadius = hasDeclaration(style, 'border-radius');
  const hasDimensions =
    width !== null && height !== null && hasVisibleLength(width) && hasVisibleLength(height);
  if (!hasRadius && !hasDimensions) {
    return {
      present: true,
      valid: false,
      node,
      reason: 'missing visible styling (background and dot dimensions/radius)',
    };
  }
  return { present: true, valid: true, node, reason: null };
}

function evaluateBadgeCandidate(cssRules, node) {
  const semantics = hasStatusSemantics(node);
  const domIndicator = findDomIndicator(cssRules, node);
  const pseudoIndicator = findPseudoIndicator(cssRules, node);
  const styled = isBadgeStyled(cssRules, node);
  const score =
    (semantics ? 4 : 0) +
    (domIndicator.valid || pseudoIndicator.valid ? 2 : 0) +
    (styled ? 2 : 0);
  return { node, semantics, domIndicator, pseudoIndicator, styled, score };
}

const checks = [];
function record(ok, passMessage, failMessage) {
  checks.push({ ok, message: ok ? passMessage : failMessage });
}

let html = '';
let css = '';
let structureOk = false;
let structureIssues = [];

try {
  html = fs.readFileSync(htmlPath, 'utf8');
  css = fs.readFileSync(cssPath, 'utf8');
  const documentNode = parseHtml(html);
  const allElements = descendants(documentNode);
  const main = allElements.find((node) => node.tag === 'main') ?? null;
  const h1 = allElements.find(
    (node) => node.tag === 'h1' && visibleText(node).includes('Service status dashboard'),
  );
  const header = h1 ? closest(h1, (node) => node.tag === 'header') : null;
  const hasStylesheet = allElements.some(
    (node) =>
      node.tag === 'link' &&
      /stylesheet/i.test(node.attrs.rel ?? '') &&
      /styles\.css(?:$|[?#])/i.test(node.attrs.href ?? ''),
  );
  const documentText = visibleText(documentNode);
  const mainText = main ? visibleText(main) : '';

  if (!header) structureIssues.push('dashboard <header> with the page title is missing');
  if (!main) structureIssues.push('<main> content is missing');
  if (!hasStylesheet) structureIssues.push('stylesheet link to styles.css is missing');
  for (const service of SERVICE_NAMES) {
    if (!mainText.includes(service)) structureIssues.push(`service "${service}" is missing`);
  }
  if (!/fictional demonstration data|demonstration data/i.test(documentText)) {
    structureIssues.push('demonstration-data disclosure is missing');
  }
  structureOk = structureIssues.length === 0;

  record(
    structureOk,
    'dashboard structure preserved (header, stylesheet, five services, demonstration-data disclosure)',
    `dashboard structure changed: ${structureIssues.join('; ')}`,
  );

  if (!header) {
    record(false, '', 'required status badge check failed because the dashboard header is missing');
  } else {
    const excludedBadgeTags = new Set(['header', 'h1', 'h2', 'main']);
    const cssRules = parseCssRules(css);
    const exactTextMatches = descendants(header).filter(
      (node) => !excludedBadgeTags.has(node.tag) && visibleText(node) === PHRASE,
    );
    let badgeEval = null;
    if (exactTextMatches.length > 0) {
      const candidates = exactTextMatches.map((node) => evaluateBadgeCandidate(cssRules, node));
      candidates.sort((a, b) => b.score - a.score || depthOf(b.node) - depthOf(a.node));
      const best = candidates[0];
      if (best && best.score > 0) {
        badgeEval = best;
        let ancestor = best.node.parent;
        while (
          ancestor &&
          ancestor !== header &&
          !excludedBadgeTags.has(ancestor.tag) &&
          !containsTag(ancestor, 'h1')
        ) {
          const ancestorText = visibleText(ancestor);
          if (ancestorText.includes(PHRASE) && ancestorText !== PHRASE) {
            const ancestorEval = evaluateBadgeCandidate(cssRules, ancestor);
            if (
              ancestorEval.semantics ||
              ancestorEval.styled ||
              ancestorEval.domIndicator.present ||
              ancestorEval.pseudoIndicator.present
            ) {
              badgeEval = null;
              break;
            }
          }
          ancestor = ancestor.parent;
        }
      }
    }

    if (!badgeEval) {
      record(
        false,
        '',
        `required exact "${PHRASE}" status badge is missing from the dashboard header`,
      );
    } else {
      const {
        semantics: hasStatusSemanticsValue,
        domIndicator,
        pseudoIndicator,
        styled: badgeStyled,
      } = badgeEval;
      record(
        true,
        `required exact "${PHRASE}" status badge is present in the dashboard header`,
        '',
      );

      const hasValidIndicator = domIndicator.valid || pseudoIndicator.valid;
      const indicatorFailure =
        domIndicator.present && !domIndicator.valid
          ? `status badge indicator is not visible: ${domIndicator.reason}`
          : pseudoIndicator.present && !pseudoIndicator.valid
            ? `status badge indicator pseudo-element is not renderable: ${pseudoIndicator.reason}`
            : 'status badge is missing a visible status indicator (aria-hidden dot or styled ::before/::after dot)';
      record(
        hasStatusSemanticsValue && hasValidIndicator,
        'status badge exposes an accessible status indicator',
        !hasStatusSemanticsValue
          ? 'status badge is missing accessible status semantics (role="status", aria-live, or status/badge naming)'
          : indicatorFailure,
      );

      const stylingFailure = !badgeStyled
        ? 'status badge is missing visible styling (background, border/padding/radius/layout)'
        : domIndicator.present && !domIndicator.valid
          ? `status badge indicator is not visible: ${domIndicator.reason}`
          : pseudoIndicator.present && !pseudoIndicator.valid
            ? `status badge indicator pseudo-element is missing rendered styling: ${pseudoIndicator.reason}`
            : 'status badge indicator is missing visible styling (background and dot dimensions/radius)';
      record(
        badgeStyled && hasValidIndicator,
        'status badge and indicator have visible styling in styles.css',
        stylingFailure,
      );
    }
  }
} catch (error) {
  record(false, '', `could not read dashboard files: ${error instanceof Error ? error.message : String(error)}`);
}

for (const check of checks) {
  console.log(`${check.ok ? 'PASS' : 'FAIL'} ${check.message}`);
}
const failed = checks.filter((check) => !check.ok);
if (failed.length > 0) {
  console.log(`FAIL verification failed: ${failed.length} check(s) failed`);
  process.exitCode = 1;
} else {
  console.log('PASS verification complete');
}
