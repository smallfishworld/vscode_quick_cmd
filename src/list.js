'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { t, errorText, resolveLocale } = require('./i18n');
const {
  commandSteps,
  requireGroup,
  requireCommand,
  moveDrop,
} = require('./model');

/** Compact, movable list view. Client messages identify records, never executable text. */
class CommandListProvider {
  constructor(vscode, context, store, runner, onSelection = () => {}) {
    Object.assign(this, { vscode, context, store, runner, onSelection });
    this.disposables = [];
    this.generation = 0;
  }
  resolveWebviewView(view) {
    this.view = view;
    this.statusRows = undefined;
    this.needsRefresh = false;
    const generation = ++this.generation;
    this.token = randomUUID();
    const webview = view.webview;
    const media = this.vscode.Uri.joinPath(this.context.extensionUri, 'media');
    const packaged = fs.existsSync(
      path.join(this.context.extensionPath, 'media', 'codicons', 'codicon.css'),
    );
    const icons = this.vscode.Uri.joinPath(
      this.context.extensionUri,
      ...(packaged
        ? ['media', 'codicons']
        : ['node_modules', '@vscode', 'codicons', 'dist']),
    );
    webview.options = {
      enableScripts: true,
      localResourceRoots: [media, icons],
    };
    this.disposables.push(
      webview.onDidReceiveMessage((message) =>
        this.view === view && this.handleMessage(message).catch((error) => {
          if (this.view === view) {
            void webview.postMessage({
              type: 'error',
              message: errorText(error),
            });
          }
        }),
      ),
    );
    let html = fs.readFileSync(
      path.join(this.context.extensionPath, 'media', 'list.html'),
      'utf8',
    );
    const values = {
      language: resolveLocale(this.vscode.env?.language),
      cspSource: webview.cspSource,
      cssUri: webview.asWebviewUri(this.vscode.Uri.joinPath(media, 'list.css')),
      iconsUri: webview.asWebviewUri(
        this.vscode.Uri.joinPath(icons, 'codicon.css'),
      ),
      jsUri: webview.asWebviewUri(
        this.vscode.Uri.joinPath(media, 'list-client.js'),
      ),
      i18nUri: webview.asWebviewUri(this.vscode.Uri.joinPath(media, 'i18n.js')),
    };
    for (const [key, value] of Object.entries(values)) {
      html = html.replaceAll('{{' + key + '}}', String(value));
    }
    // Start the data read before the webview loads its resources and posts ready.
    const result = this.model().then(model => ({ model }), error => ({ error }));
    this.prefetch = { generation, result };
    webview.html = html;
    if (view.onDidChangeVisibility) {
      this.disposables.push(view.onDidChangeVisibility(() => {
        if (this.view !== view || !view.visible) return;
        if (this.needsRefresh) void this.refresh();
        else this.refreshStatus();
      }));
    }
    if (view.onDidDispose) {
      this.disposables.push(
        view.onDidDispose(() => {
          if (this.view === view) {
            this.view = this.prefetch = this.statusRows = undefined;
            this.generation++;
          }
        }),
      );
    }
  }
  scope() {
    return this.store.scopes()[0];
  }
  identity(message) {
    const scope = this.scope();
    if (
      !message ||
      !['command', 'group'].includes(message.kind) ||
      typeof message.groupId !== 'string' ||
      (message.kind === 'command' && typeof message.commandId !== 'string')
    ) {
      throw new Error('Invalid list request.');
    }
    return {
      kind: message.kind,
      scope,
      groupId: message.groupId,
      ...(message.kind === 'command' ? { commandId: message.commandId } : {}),
    };
  }
  async node(message) {
    const node = this.identity(message);
    const cfg = await this.store.read(node.scope);
    const group = requireGroup(cfg, node.groupId);
    if (node.kind === 'command') requireCommand(cfg, group.id, node.commandId);
    return node;
  }
  commandStatus(scope, command, tooltipBefore, tooltipAfter, previous) {
    const status = this.runner?.status(scope, command);
    const running = !!(status?.monitored && status.busy);
    const failed = !!(status?.monitored && !status.busy &&
      status.exitCode !== undefined && status.exitCode !== 0);
    const statusText = status
      ? running
        ? t('Running')
        : status.monitored
          ? status.exitCode === 0
            ? t('Succeeded')
            : status.exitCode === undefined
              ? t('Ended · status unknown')
              : t('Failed · exit code {0}', status.exitCode)
          : status.staged
            ? t('Sent without trailing Enter')
            : t('Sent · status unknown')
      : '';
    const icon = running ? 'loading' : failed ? 'error' : command.icon || 'terminal';
    if (previous?.status === statusText && previous.icon === icon && previous.running === running) {
      return previous;
    }
    return {
      icon,
      running,
      status: statusText,
      tooltip: [tooltipBefore, statusText, tooltipAfter].filter(Boolean).join('\n'),
    };
  }
  async model() {
    const scope = this.scope();
    const cfg = await this.store.read(scope);
    const requested = Number(
      this.vscode.workspace
        .getConfiguration?.('quickCmd')
        ?.get('listFontSize', 0) ?? 0,
    );
    const fontSize =
      Number.isFinite(requested) && requested > 0
        ? Math.max(10, Math.min(18, requested))
        : 0;
    const statusRows = new Map();
    const groups = cfg.groups.map(group => ({
      id: group.id,
      title: group.title,
      commands: group.commands.map(cmd => {
        const steps = commandSteps(cmd);
        const tooltipAfter = [
          ...steps.map((step, i) =>
            `${i + 1}. ${step.command}${step.execute ? ' ↵' : ' (' + t('Sent without trailing Enter') + ')'}`,
          ),
          cmd.cwd ? t('Working directory') + ': ' + cmd.cwd : '',
        ].filter(Boolean).join('\n');
        const updateStatus = (previous) => this.commandStatus(scope, cmd, cmd.description, tooltipAfter, previous);
        const state = updateStatus();
        statusRows.set(cmd.id, { updateStatus, state });
        return {
          id: cmd.id,
          title: cmd.title,
          preview: steps.map(step => step.command).join(' ; ').replace(/\s+/g, ' ').trim(),
          ...state,
        };
      }),
    }));
    return { groups, fontSize, statusRows };
  }
  async refresh(usePrefetch = false) {
    const prefetched = usePrefetch && this.prefetch?.generation === this.generation
      ? this.prefetch.result : undefined;
    this.prefetch = undefined;
    const generation = ++this.generation;
    const view = this.view;
    if (!view) return;
    if (view.visible === false) {
      this.needsRefresh = true;
      return;
    }
    this.needsRefresh = false;
    try {
      let result;
      if (prefetched) {
        const loaded = await prefetched;
        if ('error' in loaded) throw loaded.error;
        result = loaded.model;
      } else {
        result = await this.model();
      }
      if (generation === this.generation && this.view) {
        const { statusRows, ...model } = result;
        this.statusRows = statusRows;
        // Status can change while the prefetched snapshot waits for ready.
        if (prefetched && statusRows) {
          for (const group of model.groups) {
            for (const cmd of group.commands) {
              const row = statusRows.get(cmd.id);
              Object.assign(cmd, row.state = row.updateStatus(row.state));
            }
          }
        }
        const sent = await view.webview.postMessage({ type: 'model', token: this.token, ...model });
        if (sent === false && generation === this.generation) this.needsRefresh = true;
      }
    } catch (error) {
      if (generation === this.generation) {
        await this.view?.webview.postMessage({ type: 'error', message: errorText(error) });
      }
    }
  }
  refreshStatus() {
    if (this.statusQueued || !this.statusRows || !this.view) return;
    this.statusQueued = true;
    queueMicrotask(() => {
      this.statusQueued = false;
      const view = this.view;
      if (!this.statusRows || !view || view.visible === false || this.needsRefresh) return;
      const generation = this.generation;
      const changes = [];
      for (const [id, row] of this.statusRows) {
        const next = row.updateStatus(row.state);
        if (next !== row.state) {
          row.state = next;
          changes.push({ id, ...next });
        }
      }
      if (changes.length) {
        const missed = () => {
          if (generation === this.generation) this.needsRefresh = true;
        };
        void Promise.resolve(view.webview.postMessage({
          type: 'status', token: this.token, changes,
        })).then(sent => { if (sent === false) missed(); }, missed);
      }
    });
  }
  collapseAll() {
    return this.view?.webview.postMessage({ type: 'collapseAll' });
  }
  async handleMessage(message) {
    if (message?.type === 'ready') {
      await this.refresh(true);
      return;
    }
    if (!this.view || message?.token !== this.token) {
      throw new Error('Invalid list request.');
    }
    if (message.type === 'newGroup') {
      await this.vscode.commands.executeCommand('quickCmd.addGroup');
      return;
    }
    if (message.type === 'refresh') {
      await this.refresh();
      return;
    }
    if (message.type === 'drop') {
      await this.drop(message.source, message.target);
      return;
    }
    if (message.type === 'select') {
      this.onSelection(this.identity(message));
      return;
    }
    const node = await this.node(message);
    this.onSelection(node);
    const actions = {
      run: 'quickCmd.run',
      edit: 'quickCmd.editCommand',
      add: 'quickCmd.addCommand',
    };
    if (actions[message.type]) {
      if (message.type !== 'add' && node.kind !== 'command') {
        throw new Error('Invalid list request.');
      }
      await this.vscode.commands.executeCommand(actions[message.type], node);
    } else {
      throw new Error('Invalid list request.');
    }
  }
  async contextNode(command, context) {
    if (
      !this.view ||
      context.webview !== 'quickCmd.commands' ||
      context.quickCmdToken !== this.token
    ) {
      throw new Error('Invalid list request.');
    }
    const allowed =
      context.webviewSection === 'group'
        ? [
            'addCommand',
            'renameGroup',
            'moveGroupUp',
            'moveGroupDown',
            'deleteGroup',
          ]
        : context.webviewSection === 'command'
          ? [
              'run',
              'editCommand',
              'duplicateCommand',
              'moveCommandUp',
              'moveCommandDown',
              'copyShortcut',
              'stop',
              'deleteCommand',
            ]
          : [];
    if (!allowed.some((action) => command === 'quickCmd.' + action)) {
      throw new Error('Invalid list request.');
    }
    const node = await this.node({
      kind: context.webviewSection,
      groupId: context.groupId,
      commandId: context.commandId,
    });
    this.onSelection(node);
    return node;
  }
  async drop(source, target) {
    const from = await this.node(source);
    const to =
      target?.kind === 'root'
        ? { kind: 'scope', scope: this.scope() }
        : await this.node(target);
    let before, after, moved;
    await this.store.update(this.scope(), (cfg) => {
      before = structuredClone(cfg);
      moved = moveDrop(cfg, from, to);
      after = JSON.stringify(cfg);
    });
    if (!moved) {
      return;
    }
    await this.refresh();
    const selection = {
      ...from,
      groupId: from.kind === 'command' ? to.groupId : from.groupId,
    };
    this.onSelection(selection);
    await this.view?.webview.postMessage({ type: 'reveal', ...selection });
    const action = await this.vscode.window.showInformationMessage?.(
      t('Moved to {0}.', t('Groups')),
      t('Undo'),
    );
    if (action === t('Undo')) {
      await this.store.update(this.scope(), (cfg) => {
        if (JSON.stringify(cfg) !== after) {
          throw new Error(
            'Configuration changed. Undo is no longer available.',
          );
        }
        cfg.groups = before.groups;
      });
      this.onSelection(from);
      await this.refresh();
      await this.view?.webview.postMessage({ type: 'reveal', ...from });
    }
  }
  dispose() {
    for (const disposable of this.disposables) {
      disposable.dispose();
    }
    this.view = this.prefetch = this.statusRows = undefined;
    this.generation++;
  }
}
module.exports = { CommandListProvider };
