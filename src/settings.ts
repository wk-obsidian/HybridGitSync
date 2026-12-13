import { App, Modal, Notice, PluginSettingTab, Setting } from 'obsidian';
import type HybridGitSyncPlugin from './main';
import { t } from './i18n';
import { requestDeviceCode, pollForAccessToken, listRepos } from './auth/github-oauth';
import { OAuthModal } from './auth/oauth-modal';
import { GitignoreRules } from './utils/gitignore';

export interface ConfirmModalAction {
  text: string;
  /** Result value resolved by open(); null is reserved for cancel/dismiss */
  value: string;
  /** Optional short description rendered under the button */
  hint?: string;
  /** Mark button as destructive (mod-warning) */
  warning?: boolean;
}

/**
 * Modal prompting the user to pick one of several actions.
 * `open()` resolves with the selected action's value, or null when
 * canceled/dismissed.
 */
export class ConfirmModal extends Modal {
  private title: string;
  private message: string;
  private actions: ConfirmModalAction[];
  private resolveFn: ((value: string | null) => void) | null = null;

  constructor(app: App, title: string, message: string, actions: ConfirmModalAction[]) {
    super(app);
    this.title = title;
    this.message = message;
    this.actions = actions;
  }

  /**
   * Open the modal and resolve with the chosen action (null when dismissed).
   * Named differently from Modal#open (which returns void) to avoid overriding
   * the base method's void contract.
   */
  openAndWait(): Promise<string | null> {
    if (this.resolveFn) return Promise.resolve(null); // already open
    return new Promise<string | null>((resolve) => {
      this.resolveFn = resolve;
      super.open();
    });
  }

  private settle(value: string | null): void {
    if (this.resolveFn) {
      const resolve = this.resolveFn;
      this.resolveFn = null;
      resolve(value);
    }
  }

  onOpen(): void {
    const { contentEl } = this;
    contentEl.empty();

    contentEl.createEl('h2', { text: this.title });
    for (const line of this.message.split('\n')) {
      contentEl.createEl('p', { text: line });
    }

    const buttonEl = contentEl.createDiv('hgs-confirm-actions');

    for (const action of this.actions) {
      const btn = buttonEl.createEl('button', { text: action.text });
      if (action.warning) btn.addClass('mod-warning');
      btn.onclick = () => {
        this.settle(action.value);
        this.close();
      };
      if (action.hint) {
        buttonEl.createDiv({
          text: action.hint,
          cls: 'setting-item-description',
        });
      }
    }

    // Cancel button
    const cancelBtn = buttonEl.createEl('button');
    cancelBtn.textContent = t('ui.cancel');
    cancelBtn.onclick = () => this.close();
  }

  onClose(): void {
    this.settle(null); // dismiss (ESC/close) counts as cancel
    const { contentEl } = this;
    contentEl.empty();
  }
}

export interface PluginSettings {
  // Backend
  backend: 'auto' | 'git' | 'api';

  // Remote
  remoteUrl: string;           // git remote URL (desktop) or "owner/repo" (mobile)
  branch: string;              // branch to sync

  // API (mobile)
  apiProvider: 'github' | 'gitlab' | 'gitea' | 'forgejo' | 'gitee';
  apiToken: string;            // Personal Access Token
  apiBaseUrl: string;          // custom API endpoint (for self-hosted)

  // Git (desktop)
  gitPath: string;             // path to git binary

  // Auto sync
  autoSync: boolean;
  autoSyncInterval: number;    // in minutes
  syncOnStartup: boolean;
  syncOnFileChange: boolean;
  fileChangeDebounce: number;  // in seconds

  // Behavior
  commitMessage: string;       // commit message template
  pullStrategy: 'merge' | 'rebase';
  showNotice: boolean;         // show notification on sync

  // Git LFS (GitHub API backend)
  lfsEnabled: boolean;         // resolve/transfer LFS objects
  lfsMaxFileSizeMB: number;    // per-file cap for LFS transfer

  // Advanced
  debug: boolean;
}

export const DEFAULT_SETTINGS: PluginSettings = {
  backend: 'auto',
  remoteUrl: '',
  branch: 'main',
  apiProvider: 'github',
  apiToken: '',
  apiBaseUrl: '',
  gitPath: 'git',
  autoSync: true,
  autoSyncInterval: 10,
  syncOnStartup: true,
  syncOnFileChange: true,
  fileChangeDebounce: 30,
  commitMessage: 'vault backup: {{date}}',
  pullStrategy: 'merge',
  showNotice: true,
  lfsEnabled: true,
  lfsMaxFileSizeMB: 500,
  debug: false,
};

// NOTE: display() is deprecated since Obsidian 1.13.0 in favor of getSettingDefinitions().
// We keep display() because minAppVersion is 1.1.0 — the declarative API is unavailable
// on older Obsidian builds. When minAppVersion is raised to >= 1.13.0, migrate to
// getSettingDefinitions() and replace this.display() calls with this.update().
export class SettingsTab extends PluginSettingTab {
  plugin: HybridGitSyncPlugin;

  constructor(app: App, plugin: HybridGitSyncPlugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display(): void {
    const { containerEl } = this;
    containerEl.empty();

    new Setting(containerEl).setName(t('settings.title')).setHeading();

    // Platform info
    const infoEl = containerEl.createDiv('settings-platform-info');
    infoEl.createSpan({
      text: t('settings.platformInfo', {
        platform: this.plugin.getPlatformName(),
        backend: this.plugin.getActiveBackendName()
      })
    });
    containerEl.createEl('hr');

    this.renderBackendSettings(containerEl);
    this.renderRemoteSettings(containerEl);
    this.renderAutoSyncSettings(containerEl);
    this.renderBehaviorSettings(containerEl);
    this.renderLfsSettings(containerEl);
    this.renderGitignoreSettings(containerEl);
    this.renderAdvancedSettings(containerEl);
  }

  private renderBackendSettings(el: HTMLElement): void {
    new Setting(el).setName(t('settings.backend')).setHeading();

    new Setting(el)
      .setName(t('settings.backendMode'))
      .setDesc(t('settings.backendModeDesc'))
      .addDropdown(cb => cb
        .addOption('auto', t('settings.backendAuto'))
        .addOption('git', t('settings.backendGit'))
        .addOption('api', t('settings.backendApi'))
        .setValue(this.plugin.settings.backend)
        .onChange(async (value) => {
          this.plugin.settings.backend = value as PluginSettings['backend'];
          await this.plugin.saveSettings();
        }));
  }

  private renderRemoteSettings(el: HTMLElement): void {
    new Setting(el).setName(t('settings.remote')).setHeading();

    // GitHub OAuth section (only for GitHub)
    if (this.plugin.settings.apiProvider === 'github') {
      // Show current auth status
      if (this.plugin.settings.apiToken) {
        const statusEl = new Setting(el)
          .setName(t('settings.githubConnected'))
          .setDesc(t('settings.githubConnectedDesc'));

        statusEl.addButton(cb => {
          cb.setButtonText(t('settings.githubDisconnect'));
          cb.buttonEl.addClass('btn-destructive');
          cb.onClick(async () => {
            this.plugin.settings.apiToken = '';
            this.plugin.settings.remoteUrl = '';
            this.plugin.settings.branch = 'main';
            await this.plugin.saveSettings();
            this.display();
          });
        });
      } else {
        // Show connect button
        new Setting(el)
          .setName(t('settings.githubConnect'))
          .setDesc(t('settings.githubConnectDesc'))
          .addButton(cb => cb
            .setButtonText(t('settings.githubConnectButton'))
            .setCta()
            .onClick(async () => {
              await this.startOAuthFlow();
            }));
      }
    }

    // Manual token input (for non-GitHub or manual mode)
    if (this.plugin.settings.apiProvider !== 'github' || !this.plugin.settings.apiToken) {
      new Setting(el)
        .setName(t('settings.apiToken'))
        .setDesc(t('settings.apiTokenDesc'))
        .addText(cb => {
          cb.inputEl.type = 'password';
          cb.inputEl.addClass('settings-full-width');
          cb
            .setPlaceholder('ghp_xxxx...')
            .setValue(this.plugin.settings.apiToken)
            .onChange(async (value) => {
              this.plugin.settings.apiToken = value;
              await this.plugin.saveSettings();
            });
        });
    }

    // Repo selection (only when connected to GitHub)
    if (this.plugin.settings.apiProvider === 'github' && this.plugin.settings.apiToken) {
      const repoSetting = new Setting(el)
        .setName(t('settings.selectRepo'))
        .setDesc(t('settings.selectRepoDesc'));

      // Create dropdown on its own line
      const dropdownEl = repoSetting.settingEl.createEl('select', { cls: 'settings-repo-select' });

      // Add placeholder option
      const placeholderOption = dropdownEl.createEl('option');
      placeholderOption.value = '';
      placeholderOption.textContent = t('settings.selectRepoPlaceholder');

      // Load repos asynchronously
      void this.loadReposToElement(dropdownEl);

      dropdownEl.addEventListener('change', () => {
        const value = dropdownEl.value;
        if (value) {
          this.plugin.settings.remoteUrl = value;
          // Auto-set branch from repo
          void listRepos(this.plugin.settings.apiToken).then(repos => {
            const repo = repos.find(r => r.fullName === value);
            if (repo) {
              this.plugin.settings.branch = repo.defaultBranch;
            }
            void this.plugin.saveSettings();
            this.display();
          });
        }
      });
    }

    // Manual remote URL input
    const remoteUrlPlaceholder = this.plugin.settings.apiProvider === 'gitlab'
      ? 'namespace/project'
      : 'owner/repo';
    new Setting(el)
      .setName(t('settings.remoteUrl'))
      .setDesc(t('settings.remoteUrlDesc'))
      .addText(cb => cb
        .setPlaceholder(remoteUrlPlaceholder)
        .setValue(this.plugin.settings.remoteUrl)
        .onChange(async (value) => {
          this.plugin.settings.remoteUrl = value;
          await this.plugin.saveSettings();
        }));

    new Setting(el)
      .setName(t('settings.branch'))
      .setDesc(t('settings.branchDesc'))
      .addText(cb => cb
        .setPlaceholder('main')
        .setValue(this.plugin.settings.branch)
        .onChange(async (value) => {
          this.plugin.settings.branch = value;
          await this.plugin.saveSettings();
        }));

    // API provider selection
    new Setting(el)
      .setName(t('settings.apiProvider'))
      .setDesc(t('settings.apiProviderDesc'))
      .addDropdown(cb => cb
        .addOption('github', 'GitHub')
        .addOption('gitlab', 'GitLab')
        .addOption('gitea', 'Gitea')
        .addOption('forgejo', 'Forgejo')
        .addOption('gitee', 'Gitee')
        .setValue(this.plugin.settings.apiProvider)
        .onChange(async (value) => {
          this.plugin.settings.apiProvider = value as PluginSettings['apiProvider'];
          await this.plugin.saveSettings();
          this.display();
        }));

    // Show provider-specific description and placeholder for the API base URL
    const customUrlDesc = this.plugin.settings.apiProvider === 'forgejo'
      ? t('settings.customApiUrlDescForgejo')
      : this.plugin.settings.apiProvider === 'gitea'
        ? t('settings.customApiUrlDescGitea')
        : this.plugin.settings.apiProvider === 'gitee'
          ? t('settings.customApiUrlDescGitee')
          : this.plugin.settings.apiProvider === 'gitlab'
            ? t('settings.customApiUrlDescGitlab')
            : t('settings.customApiUrlDesc');
    const customUrlPlaceholder = this.plugin.settings.apiProvider === 'forgejo'
      ? 'https://codeberg.org/api/v1'
      : this.plugin.settings.apiProvider === 'gitea'
        ? 'https://your-gitea.com/api/v1'
        : this.plugin.settings.apiProvider === 'gitee'
          ? 'https://gitee.com/api/v5'
          : this.plugin.settings.apiProvider === 'gitlab'
            ? 'https://gitlab.com/api/v4'
            : 'https://api.github.com';

    new Setting(el)
      .setName(t('settings.customApiUrl'))
      .setDesc(customUrlDesc)
      .addText(cb => cb
        .setPlaceholder(customUrlPlaceholder)
        .setValue(this.plugin.settings.apiBaseUrl)
        .onChange(async (value) => {
          this.plugin.settings.apiBaseUrl = value;
          await this.plugin.saveSettings();
        }));

    // Git settings (desktop)
    new Setting(el)
      .setName(t('settings.gitPath'))
      .setDesc(t('settings.gitPathDesc'))
      .addText(cb => cb
        .setPlaceholder('git')
        .setValue(this.plugin.settings.gitPath)
        .onChange(async (value) => {
          this.plugin.settings.gitPath = value;
          await this.plugin.saveSettings();
        }));
  }

  private renderAutoSyncSettings(el: HTMLElement): void {
    new Setting(el).setName(t('settings.autoSync')).setHeading();

    new Setting(el)
      .setName(t('settings.enableAutoSync'))
      .setDesc(t('settings.enableAutoSyncDesc'))
      .addToggle(cb => cb
        .setValue(this.plugin.settings.autoSync)
        .onChange(async (value) => {
          this.plugin.settings.autoSync = value;
          await this.plugin.saveSettings();
        }));

    new Setting(el)
      .setName(t('settings.syncInterval'))
      .setDesc(t('settings.syncIntervalDesc'))
      .addText(cb => cb
        .setPlaceholder('10')
        .setValue(String(this.plugin.settings.autoSyncInterval))
        .onChange(async (value) => {
          this.plugin.settings.autoSyncInterval = parseInt(value) || 10;
          await this.plugin.saveSettings();
        }));

    new Setting(el)
      .setName(t('settings.syncOnStartup'))
      .setDesc(t('settings.syncOnStartupDesc'))
      .addToggle(cb => cb
        .setValue(this.plugin.settings.syncOnStartup)
        .onChange(async (value) => {
          this.plugin.settings.syncOnStartup = value;
          await this.plugin.saveSettings();
        }));

    new Setting(el)
      .setName(t('settings.syncOnFileChange'))
      .setDesc(t('settings.syncOnFileChangeDesc'))
      .addToggle(cb => cb
        .setValue(this.plugin.settings.syncOnFileChange)
        .onChange(async (value) => {
          this.plugin.settings.syncOnFileChange = value;
          await this.plugin.saveSettings();
        }));

    new Setting(el)
      .setName(t('settings.fileChangeDebounce'))
      .setDesc(t('settings.fileChangeDebounceDesc'))
      .addText(cb => cb
        .setPlaceholder('30')
        .setValue(String(this.plugin.settings.fileChangeDebounce))
        .onChange(async (value) => {
          this.plugin.settings.fileChangeDebounce = parseInt(value) || 30;
          await this.plugin.saveSettings();
        }));
  }

  private renderBehaviorSettings(el: HTMLElement): void {
    new Setting(el).setName(t('settings.behavior')).setHeading();

    new Setting(el)
      .setName(t('settings.commitMessage'))
      .setDesc(t('settings.commitMessageDesc'))
      .addText(cb => cb
        .setPlaceholder('vault backup: {{date}}')
        .setValue(this.plugin.settings.commitMessage)
        .onChange(async (value) => {
          this.plugin.settings.commitMessage = value;
          await this.plugin.saveSettings();
        }));

    new Setting(el)
      .setName(t('settings.pullStrategy'))
      .setDesc(t('settings.pullStrategyDesc'))
      .addDropdown(cb => cb
        .addOption('rebase', t('settings.pullStrategyRebase'))
        .addOption('merge', t('settings.pullStrategyMerge'))
        .setValue(this.plugin.settings.pullStrategy)
        .onChange(async (value) => {
          this.plugin.settings.pullStrategy = value as 'merge' | 'rebase';
          await this.plugin.saveSettings();
        }));

    new Setting(el)
      .setName(t('settings.showNotifications'))
      .setDesc(t('settings.showNotificationsDesc'))
      .addToggle(cb => cb
        .setValue(this.plugin.settings.showNotice)
        .onChange(async (value) => {
          this.plugin.settings.showNotice = value;
          await this.plugin.saveSettings();
        }));
  }

  private renderLfsSettings(el: HTMLElement): void {
    new Setting(el).setName(t('settings.lfs')).setHeading();

    new Setting(el)
      .setName(t('settings.lfsEnabled'))
      .setDesc(t('settings.lfsEnabledDesc'))
      .addToggle(cb => cb
        .setValue(this.plugin.settings.lfsEnabled)
        .onChange(async (value) => {
          this.plugin.settings.lfsEnabled = value;
          await this.plugin.saveSettings();
        }));

    new Setting(el)
      .setName(t('settings.lfsMaxSize'))
      .setDesc(t('settings.lfsMaxSizeDesc'))
      .addText(cb => cb
        .setPlaceholder('500')
        .setValue(String(this.plugin.settings.lfsMaxFileSizeMB))
        .onChange(async (value) => {
          const parsed = parseInt(value, 10);
          const clamped = Number.isFinite(parsed) ? Math.min(4096, Math.max(1, parsed)) : 500;
          this.plugin.settings.lfsMaxFileSizeMB = clamped;
          await this.plugin.saveSettings();
        }));
  }

  private renderAdvancedSettings(el: HTMLElement): void {
    new Setting(el).setName(t('settings.advanced')).setHeading();

    new Setting(el)
      .setName(t('settings.debugMode'))
      .setDesc(t('settings.debugModeDesc'))
      .addToggle(cb => cb
        .setValue(this.plugin.settings.debug)
        .onChange(async (value) => {
          this.plugin.settings.debug = value;
          await this.plugin.saveSettings();
        }));

    // Clear sync state
    new Setting(el)
      .setName(t('settings.clearSyncState'))
      .setDesc(t('settings.clearSyncStateDesc'))
      .addButton(cb => {
        cb.setButtonText(t('settings.clearSyncStateButton'));
        // Destructive styling via CSS class: setDestructive() requires a newer
        // Obsidian than our declared minAppVersion
        cb.buttonEl.addClass('mod-warning');
        cb.onClick(() => {
          const modal = new ConfirmModal(
            this.app,
            t('settings.clearSyncStateConfirmTitle'),
            t('settings.clearSyncStateConfirmDesc'),
            [{
              text: t('settings.clearSyncStateButton'),
              value: 'confirm',
              warning: true,
            }]
          );
          void modal.openAndWait().then((action) => {
            if (action === 'confirm') {
              void this.plugin.clearSyncState();
            }
          });
        });
      });
  }

  private renderGitignoreSettings(el: HTMLElement): void {
    new Setting(el).setName(t('settings.gitignore')).setHeading();

    // Description
    new Setting(el)
      .setName(t('settings.gitignoreRules'))
      .setDesc(t('settings.gitignoreRulesDesc'));

    // Create container for textarea and buttons
    const containerEl = el.createDiv({ cls: 'settings-gitignore-container' });

    // Create textarea for .gitignore content
    const textareaEl = containerEl.createEl('textarea', { cls: 'settings-gitignore-textarea' });

    // Load current .gitignore content
    void this.loadGitignoreContent(textareaEl);

    // Buttons container
    const buttonEl = containerEl.createDiv({ cls: 'settings-gitignore-buttons' });

    // Save button
    const saveBtn = buttonEl.createEl('button');
    saveBtn.textContent = t('settings.gitignoreSave');
    saveBtn.addClass('mod-cta');
    saveBtn.onclick = () => {
      void this.saveGitignoreContent(textareaEl.value);
    };

    // Reset button
    const resetBtn = buttonEl.createEl('button');
    resetBtn.textContent = t('settings.gitignoreReset');
    resetBtn.onclick = () => {
      void this.resetGitignoreContent(textareaEl);
    };
  }

  private async loadGitignoreContent(textarea: HTMLTextAreaElement): Promise<void> {
    try {
      const content = await this.plugin.app.vault.adapter.read('.gitignore');
      textarea.value = content;
    } catch {
      textarea.value = '# .gitignore not found';
    }
  }

  private async saveGitignoreContent(content: string): Promise<void> {
    try {
      await this.plugin.app.vault.adapter.write('.gitignore', content);
      // Reload gitignore rules
      this.plugin.gitignore = new GitignoreRules(this.plugin.app.vault.configDir);
      this.plugin.gitignore.addRules(content);
      new Notice(t('notice.gitignoreSaved'));
    } catch (error) {
      console.error('[HybridGitSync] Failed to save .gitignore:', error);
      new Notice(t('notice.gitignoreSaveFailed'));
    }
  }

  private async resetGitignoreContent(textarea: HTMLTextAreaElement): Promise<void> {
    const defaultContent = this.plugin.gitignore.getDefaultContent();
    textarea.value = defaultContent;
    await this.saveGitignoreContent(defaultContent);
  }

  private async startOAuthFlow(): Promise<void> {
    try {
      // Step 1: Get device code
      const { device_code, user_code, verification_uri, expires_in } = await requestDeviceCode();

      // Step 2: Show modal with code
      const modal = new OAuthModal(this.app, user_code, verification_uri);
      modal.open();

      // Step 3: Poll for token in background (use device_code, not user_code!)
      const result = await pollForAccessToken(device_code, 5, Math.floor(expires_in / 5));

      // Step 4: Close modal
      modal.close();

      if (result.success && result.token) {
        this.plugin.settings.apiToken = result.token;
        await this.plugin.saveSettings();
        new Notice(t('notice.oauthSuccess', { username: result.username || '' }));
        this.display(); // Refresh to show repo selector
      } else {
        new Notice(t('notice.oauthFailed'));
      }
    } catch (error) {
      console.error('[HybridGitSync] OAuth error:', error);
      new Notice(t('notice.oauthError'));
    }
  }

  private async loadReposToElement(selectEl: HTMLSelectElement): Promise<void> {
    try {
      const repos = await listRepos(this.plugin.settings.apiToken);
      for (const repo of repos) {
        const option = selectEl.createEl('option');
        option.value = repo.fullName;
        option.textContent = repo.private ? `🔒 ${repo.fullName}` : repo.fullName;
      }
      // Set current value if exists
      if (this.plugin.settings.remoteUrl) {
        selectEl.value = this.plugin.settings.remoteUrl;
      }
    } catch (error) {
      console.error('[HybridGitSync] Failed to load repos:', error);
    }
  }
}
