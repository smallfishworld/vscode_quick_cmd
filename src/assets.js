'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { randomBytes } = require('node:crypto');

const texts = new Map();
const packagedIcons = new Map();

/** Static files never change while the extension host runs; read each once. */
function readText(target) {
  let text = texts.get(target);
  if (text === undefined) {
    text = fs.readFileSync(target, 'utf8');
    texts.set(target, text);
  }
  return text;
}

function readTemplate(extensionPath, file) {
  return readText(path.join(extensionPath, 'media', file));
}

/** The packaged VSIX ships codicons under media/; the source tree uses node_modules. */
function iconsDirectory(extensionPath) {
  let directory = packagedIcons.get(extensionPath);
  if (directory === undefined) {
    const packaged = fs.existsSync(path.join(extensionPath, 'media', 'codicons', 'codicon.css'));
    directory = packaged
      ? path.join(extensionPath, 'media', 'codicons')
      : path.join(extensionPath, 'node_modules', '@vscode', 'codicons', 'dist');
    packagedIcons.set(extensionPath, directory);
  }
  return directory;
}

/** The stylesheet points at its font relative to itself; inline, it needs the webview URI. */
function iconStylesheet(extensionPath, fontUri) {
  return readText(path.join(iconsDirectory(extensionPath), 'codicon.css')).replace(
    /url\(\s*["']?\.\/codicon\.ttf[^"')]*["']?\s*\)/g,
    () => `url("${fontUri}")`,
  );
}

/** A literal close tag or comment opener inside inline text would end the element early. */
function inlineSafe(text) {
  return text.replaceAll('<!--', '<\\!--').replaceAll('</script', '<\\/script').replaceAll('</style', '<\\/style');
}

/** Substitute `{{key}}` placeholders; cspSource and nonce are webview-specific. */
function fillTemplate(text, values) {
  for (const [key, value] of Object.entries(values)) {
    text = text.replaceAll('{{' + key + '}}', String(value));
  }
  return text;
}

/**
 * Build the webview document with every stylesheet and script inlined.
 *
 * In a remote window each external file is a separate round trip over the
 * SSH link, and the icon font is only requested after its stylesheet arrives,
 * so the list could not render until several sequential round trips finished.
 * One document carries everything; only the font file remains external and it
 * does not block scripts. Templates keep their `<link>`/`<script src>` form so
 * the visual preview build can still resolve them.
 */
function webviewDocument(vscode, context, webview, view) {
  const media = vscode.Uri.joinPath(context.extensionUri, 'media');
  const icons = vscode.Uri.file(iconsDirectory(context.extensionPath));
  webview.options = { enableScripts: true, localResourceRoots: [media, icons] };
  const nonce = randomBytes(16).toString('base64');
  const fontUri = String(webview.asWebviewUri(vscode.Uri.joinPath(icons, 'codicon.ttf')));
  const inline = (file) => inlineSafe(readTemplate(context.extensionPath, file));
  let html = readTemplate(context.extensionPath, view.template);
  // Replacer functions keep `$` sequences in the inlined code literal.
  html = html
    .replace(/<link\s+href="\{\{iconsUri\}\}"[^>]*>/, () => `<style nonce="{{nonce}}">${inlineSafe(iconStylesheet(context.extensionPath, fontUri))}</style>`)
    .replace(/<link\s+href="\{\{cssUri\}\}"[^>]*>/, () => `<style nonce="{{nonce}}">${inline(view.css)}</style>`)
    .replace(/<script\s+src="\{\{i18nUri\}\}"[^>]*><\/script>/, () => `<script nonce="{{nonce}}">${inline('i18n.js')}</script>`)
    .replace(/<script\s+src="\{\{jsUri\}\}"[^>]*><\/script>/, () => `<script nonce="{{nonce}}">${inline(view.js)}</script>`)
    .replaceAll('style-src {{cspSource}}', "style-src {{cspSource}} 'nonce-{{nonce}}'")
    .replaceAll('script-src {{cspSource}}', "script-src {{cspSource}} 'nonce-{{nonce}}'");
  return fillTemplate(html, {
    cspSource: webview.cspSource,
    nonce,
    language: view.language,
  });
}

module.exports = { readTemplate, readText, iconsDirectory, fillTemplate, webviewDocument };
