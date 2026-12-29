'use strict';
const { randomUUID } = require('node:crypto');
const { t, errorText, resolveLocale } = require('./i18n');
const { webviewDocument } = require('./assets');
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
    this.lastModel = undefined;
  }
  resolveWebviewView(view) {
    this.view = view;
    this.token = randomUUID();
    this.lastModel = undefined;
    const webview = view.webview;
    webview.html = webviewDocument(this.vscode, this.context, webview, {
      template: 'list.html',
      css: 'list.css',
      js: 'list-client.js',
      language: resolveLocale(this.vscode.env?.language),
    });
    this.disposables.push(
      webview.onDidReceiveMessage((message) =>
        this.handleMessage(message).catch((error) => {
          if (this.view === view) {
            void webview.postMessage({
              type: 'error',
              message: errorText(error),
            });
          }
        }),
      ),
    );
    if (view.onDidDispose) {
      this.disposables.push(
        view.onDidDispose(() => {
          if (this.view === view) {
            this.view = undefined;
            this.generation++;
          }
        }),
      );
    }
  }
  scope() {
    return this.store.scopes()[0];
  }
  async node(message) {
    const scope = this.scope();
    const cfg = await this.store.read(scope);
    if (
      !message ||
      !['command', 'group'].includes(message.kind) ||
      typeof message.groupId !== 'string'
    ) {
      throw new Error('Invalid list request.');
    }
    const group = requireGroup(cfg, message.groupId);
    if (message.kind === 'command') {
      requireCommand(cfg, group.id, message.commandId);
    }
    return {
      kind: message.kind,
      scope,
      groupId: group.id,
      ...(message.kind === 'command' ? { commandId: message.commandId } : {}),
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
    return {
      groups: cfg.groups.map((group) => ({
        id: group.id,
        title: group.title,
        commands: group.commands.map((cmd) => {
          const steps = commandSteps(cmd);
          const status = this.runner?.status(scope, cmd);
          const running = !!(status?.monitored && status.busy);
          const failed = !!(
            status?.monitored &&
            !status.busy &&
            status.exitCode !== undefined &&
            status.exitCode !== 0
          );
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
          return {
            id: cmd.id,
            title: cmd.title,
            icon: running
              ? 'loading'
              : failed
                ? 'error'
                : cmd.icon || 'terminal',
            running,
            preview: steps
              .map((step) => step.command)
              .join(' ; ')
              .replace(/\s+/g, ' ')
              .trim(),
            status: statusText,
            tooltip: [
              cmd.description,
              statusText,
              ...steps.map(
                (step, index) =>
                  `${index + 1}. ${step.command}${step.execute ? ' ↵' : ' (' + t('Sent without trailing Enter') + ')'}`,
              ),
              cmd.cwd ? t('Working directory') + ': ' + cmd.cwd : '',
            ]
              .filter(Boolean)
              .join('\n'),
          };
        }),
      })),
      fontSize,
    };
  }
  async refresh(force = false) {
    const generation = ++this.generation;
    if (!this.view) {
      return;
    }
    try {
      const model = await this.model();
      if (generation === this.generation && this.view) {
        const packet = { type: 'model', token: this.token, ...model };
        // An unchanged model would only make the webview rebuild the same DOM.
        const text = JSON.stringify(packet);
        if (force || text !== this.lastModel) {
          await this.view.webview.postMessage(packet);
          this.lastModel = text;
        }
      }
    } catch (error) {
      if (generation === this.generation) {
        await this.view?.webview.postMessage({
          type: 'error',
          message: errorText(error),
        });
      }
    }
  }
  collapseAll() {
    return this.view?.webview.postMessage({ type: 'collapseAll' });
  }
  async handleMessage(message) {
    if (message?.type === 'ready') {
      // A (re)loaded webview has no DOM yet, so its first model is always sent.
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
    const node = await this.node(message);
    this.onSelection(node);
    if (message.type === 'select') {
      return;
    }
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
    this.view = undefined;
    this.generation++;
  }
}
module.exports = { CommandListProvider };
