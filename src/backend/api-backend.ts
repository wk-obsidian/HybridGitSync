import { requestUrl, RequestUrlParam, RequestUrlResponse, Vault } from 'obsidian';
import { SyncBackend, SyncResult, SyncStatus, FileChange } from './base';
import { SyncStateManager } from '../sync/state';
import { GitignoreRules, ensureGitAttributesUnignored } from '../utils/gitignore';
import { GitAttributesRules } from '../utils/gitattributes';
import {
  GitHubLfsClient,
  LfsPointer,
  parseLfsPointer,
  formatLfsPointer,
  sha256Hex,
} from '../utils/lfs';
import { Logger, LogLevel } from '../utils/logger';
import { t } from '../i18n';
import { getErrorMessage, toError } from '../utils/error';
import { isBinaryFile } from '../utils/binary';
import { TempFileManager } from '../utils/temp-file';

export type ApiProvider = 'github' | 'gitlab' | 'gitea' | 'forgejo' | 'gitee';

interface ApiConfig {
  provider: ApiProvider;
  token: string;
  repo: string;       // "owner/repo"
  branch: string;     // default branch
  baseUrl?: string;   // custom API endpoint for self-hosted
  commitMessage?: string; // commit message template with {{date}} and {{path}}
  lfsEnabled?: boolean;        // resolve/transfer LFS objects (GitHub only)
  lfsMaxFileSizeMB?: number;   // per-file cap for LFS transfer
}

interface FileEntry {
  name: string;
  path: string;
  sha: string;
  size: number;
  type: 'file' | 'dir';
}

interface RepoInfo {
  default_branch: string;
}

interface GitTreeItem {
  path: string;
  sha: string;
  type: 'blob' | 'tree';
}

interface GitTreeResponse {
  tree: GitTreeItem[];
  truncated?: boolean;
}

/** GitHub/Gitea/Gitee git ref response */
interface GitRef {
  object: { sha: string; type?: string };
}

/** GitLab tree item (uses `id` instead of `sha`) */
interface GitLabTreeItem {
  id: string;
  name: string;
  path: string;
  type: 'tree' | 'blob';
}

/** GitHub/Gitea/Gitee contents list item */
interface GitHubContentsItem {
  name: string;
  path: string;
  sha: string;
  size: number;
  type: 'file' | 'dir';
}

interface CommitInfo {
  sha: string;
  message: string;
  author: string;
  date: string;
  files?: string[];
}

interface CommitDetail {
  sha: string;
  message: string;
  author: string;
  date: string;
  files: Array<{
    path: string;
    status: string;
    additions: number;
    deletions: number;
    previousPath?: string; // for renames: the old path before rename
  }>;
}

interface FileContent {
  type: string;
  encoding: string;
  content: string;
  sha: string;
}

/** GitHub file content response (includes download_url for large files) */
interface GitHubFileContent extends FileContent {
  download_url?: string;
  size?: number;
}

/** GitLab file content response */
interface GitLabFileContent {
  content?: string;
  encoding?: string;
  blob_id?: string;
  size?: number;
}

interface PutFileResponse {
  content: { sha: string };
}

export class ApiBackend extends SyncBackend {
  readonly name: string;
  private config: ApiConfig;
  private baseUrl: string;
  private vault: Vault;
  private stateManager: SyncStateManager;
  private gitignore: GitignoreRules;
  private debug: boolean;
  private logger: Logger;
  private tempFileManager: TempFileManager;
  private gitAttrs: GitAttributesRules;
  private lfsClient: GitHubLfsClient | null;

  constructor(vault: Vault, config: ApiConfig, gitignore?: GitignoreRules, debug: boolean = false) {
    super();
    this.vault = vault;
    this.config = config;
    this.name = `api-${config.provider}`;
    this.baseUrl = config.baseUrl || this.getDefaultBaseUrl(config.provider);
    // GitLab serves its API under /api/v4 - normalize self-hosted base URLs
    // that only provide the host (e.g. https://jihulab.com/)
    if (config.provider === 'gitlab') {
      const normalized = this.baseUrl.replace(/\/+$/, '');
      if (!normalized.endsWith('/api/v4')) {
        this.baseUrl = `${normalized}/api/v4`;
      }
    }
    // Gitea and Forgejo serve their APIs under /api/v1 - normalize self-hosted base URLs
    if (config.provider === 'gitea' || config.provider === 'forgejo') {
      const normalized = this.baseUrl.replace(/\/+$/, '');
      this.baseUrl = normalized.endsWith('/api/v1') ? normalized : `${normalized}/api/v1`;
    }
    this.stateManager = new SyncStateManager(vault);
    this.gitignore = gitignore || new GitignoreRules(vault.configDir);
    this.debug = debug;
    this.logger = new Logger('ApiBackend', debug ? LogLevel.DEBUG : LogLevel.INFO);
    this.tempFileManager = new TempFileManager(vault, debug);
    this.gitAttrs = new GitAttributesRules();
    this.lfsClient = null;
    this.log('ApiBackend created', {
      hasVault: !!vault,
      hasAdapter: !!vault?.adapter,
      repo: config.repo,
      branch: config.branch,
    });
  }

  private log(...args: unknown[]): void {
    if (this.debug) {
      this.logger.info(...args);
    }
  }

  // ===== Git LFS helpers (GitHub only) =====

  /** True when LFS transfer/resolution is active for this backend. */
  private get lfsActive(): boolean {
    return this.config.provider === 'github'
      && this.config.lfsEnabled !== false
      && this.gitAttrs.hasLfsPatterns();
  }

  /** True if `path` matches a filter=lfs rule (regardless of the toggle). */
  isLfsPath(path: string): boolean {
    return this.config.provider === 'github' && this.gitAttrs.isLfsTracked(path);
  }

  private lfsMaxBytes(): number {
    return (this.config.lfsMaxFileSizeMB ?? 500) * 1024 * 1024;
  }

  /** LFS Batch API endpoint derived from the API base URL (decision #8). */
  private lfsEndpoint(): string {
    let base = this.baseUrl.replace(/\/+$/, '');
    if (base.startsWith('https://api.')) {
      base = 'https://' + base.slice('https://api.'.length);
    } else if (base.startsWith('http://api.')) {
      base = 'http://' + base.slice('http://api.'.length);
    }
    base = base.replace(/\/api\/v3$/, '');
    return `${base}/${this.config.repo}.git/info/lfs`;
  }

  private getLfsClient(): GitHubLfsClient {
    if (!this.lfsClient) {
      // Part store lets interrupted downloads resume from saved Range chunks
      this.lfsClient = new GitHubLfsClient(
        this.lfsEndpoint(),
        this.config.token,
        this.debug,
        {
          readPart: (oid, index) => this.tempFileManager.readLfsPart(oid, index),
          writePart: (oid, index, data) => this.tempFileManager.writeLfsPart(oid, index, data),
          clearParts: (oid) => this.tempFileManager.clearLfsParts(oid),
        }
      );
    }
    return this.lfsClient;
  }

  /**
   * Load .gitattributes rules (root + nested) from local and/or remote, then
   * silently un-ignore .gitattributes if LFS patterns are in use. Must run
   * before shouldIgnore filters that would drop .gitattributes.
   */
  private async loadGitAttributes(remoteMap?: Map<string, string>): Promise<void> {
    if (this.config.provider !== 'github' || this.config.lfsEnabled === false) {
      return;
    }

    const candidates = new Set<string>();

    // Local walk: deliberately does NOT filter by shouldIgnore — the default
    // .* rule is exactly what hides .gitattributes from us.
    const collectLocal = async (dir: string): Promise<void> => {
      let listing: { files: string[]; folders: string[] };
      try {
        listing = await this.vault.adapter.list(dir);
      } catch {
        return;
      }
      for (const file of listing.files) {
        const name = file.split('/').pop();
        if (name === '.gitattributes') candidates.add(file);
      }
      for (const folder of listing.folders) {
        await collectLocal(folder);
      }
    };
    await collectLocal('');

    if (remoteMap) {
      for (const path of remoteMap.keys()) {
        const name = path.split('/').pop();
        if (name === '.gitattributes') candidates.add(path);
      }
    }

    // Shallow rules first so deeper files override (last-match-wins)
    const ordered = [...candidates].sort((a, b) => a.split('/').length - b.split('/').length || a.localeCompare(b));

    for (const path of ordered) {
      try {
        let content: string | null = null;
        try {
          content = await this.vault.adapter.read(path);
        } catch {
          content = null;
        }
        if (content === null) {
          const remote = await this.getFile(path, { resolveLfs: false });
          if (remote && typeof remote.content === 'string') {
            content = remote.content;
          }
        }
        if (content !== null) {
          const dir = path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '';
          this.gitAttrs.addRules(content, dir);
          this.log(`Loaded .gitattributes rules from ${path}`);
        }
      } catch (e) {
        this.log(`Failed to load ${path}:`, getErrorMessage(e));
      }
    }

    if (this.gitAttrs.hasLfsPatterns()) {
      try {
        const wrote = await ensureGitAttributesUnignored(this.vault);
        if (wrote) {
          this.gitignore.addRules('!.gitattributes');
          this.log('Updated .gitignore to allow .gitattributes');
        }
      } catch (e) {
        this.log('Failed to un-ignore .gitattributes:', getErrorMessage(e));
      }
    }
  }

  async isAvailable(): Promise<boolean> {
    try {
      let repoInfo: RepoInfo;
      if (this.config.provider === 'gitlab') {
        // GitLab: project lookup by URL-encoded path (namespace%2Fproject)
        repoInfo = await this.apiRequest<RepoInfo>('GET',
          `/projects/${this.gitlabProjectId()}`
        );
      } else {
        repoInfo = await this.apiRequest<RepoInfo>('GET', `/repos/${this.config.repo}`);
      }
      this.log('isAvailable: repoInfo.default_branch =', repoInfo?.default_branch, '| config.branch =', this.config.branch);
      // Auto-detect default branch when user hasn't explicitly configured one.
      // Default settings use 'main' — if the branch is still 'main' or empty,
      // adopt the remote's actual default. A custom value (e.g. 'dev') is kept.
      if (repoInfo.default_branch && (!this.config.branch || this.config.branch === 'main')) {
        this.log(`Auto-detecting branch: → ${repoInfo.default_branch}`);
        this.config.branch = repoInfo.default_branch;
      }
      return true;
    } catch (error) {
      console.error('[HybridGitSync] Backend availability check failed:', getErrorMessage(error));
      return false;
    }
  }

  /**
   * Check if the remote repository is empty (no commits, no branches)
   */
  async isEmptyRepo(): Promise<boolean> {
    try {
      if (this.config.provider === 'gitlab') {
        // GitLab: an empty repository has no branches
        const branches = await this.apiRequest<unknown[]>('GET',
          `/projects/${this.gitlabProjectId()}/repository/branches`
        );
        return Array.isArray(branches) && branches.length === 0;
      }
      if (this.config.provider === 'gitea' || this.config.provider === 'forgejo') {
        // Gitea has no Git Data API - check the branches endpoint instead
        // Gitea returns null (not []) for empty repos
        const branches = await this.apiRequest<unknown[]>('GET',
          `/repos/${this.config.repo}/branches`
        );
        return !branches || (Array.isArray(branches) && branches.length === 0);
      }
      // GitHub/Gitee: use branches list endpoint (avoids stale branch name issues)
      const branches = await this.apiRequest<unknown[]>('GET',
        `/repos/${this.config.repo}/branches`
      );
      return !Array.isArray(branches) || branches.length === 0;
    } catch (error) {
      // 409 is GitHub's "Git Repository is empty" - definitive.
      const msg = getErrorMessage(error);
      if (msg.includes('409')) {
        this.log('Repository is empty (409)');
        return true;
      }
      // A 404 on the branch list may mean an empty repo (some providers) or
      // a missing/unauthorized repository. Only report "empty" when the
      // repository itself is reachable, otherwise a stale URL or a
      // permission problem would be mistaken for a wiped remote and trigger
      // the reset prompt.
      if (msg.includes('404')) {
        const repoPath = this.config.provider === 'gitlab'
          ? `/projects/${this.gitlabProjectId()}`
          : `/repos/${this.config.repo}`;
        try {
          await this.apiRequest('GET', repoPath);
          this.log('No branches returned; repository is reachable - treating as empty');
          return true;
        } catch {
          throw error;
        }
      }
      // Other errors (network, auth) -> rethrow
      throw error;
    }
  }

  /**
   * Initialize an empty repository by creating the first commit with .gitignore
   */
  async initializeRepo(): Promise<SyncResult> {
    try {
      this.log('Initializing empty repository...');

      // Get .gitignore content
      const gitignoreContent = this.gitignore.getDefaultContent();
      const base64Content = this.encodeBase64Text(gitignoreContent);

      if (this.config.provider === 'gitlab') {
        // GitLab: use Commits API (creates branch automatically)
        await this.initializeGitlabRepo(gitignoreContent);
      } else {
        // GitHub/Gitea: use Git Data API chain
        await this.initializeGithubGiteaRepo(base64Content);
      }

      this.log('Repository initialized successfully');
      return {
        success: true,
        message: t('repo.initialized'),
      };
    } catch (error) {
      const errorMsg = getErrorMessage(error);
      console.error('[HybridGitSync] Failed to initialize repository:', errorMsg);
      console.error('[HybridGitSync] Full error:', error);
      return {
        success: false,
        message: t('repo.initFailed', { message: errorMsg }),
        error: toError(error),
      };
    }
  }

  /**
   * HTTP method for the GitHub-style Contents API write route.
   *
   * GitHub exposes a single PUT "create or update file contents" route and
   * answers 404 to anything else. Gitea/Forgejo/Gitee split that route:
   * POST creates, PUT updates (and takes the blob sha).
   */
  private contentsWriteMethod(isCreate: boolean): 'POST' | 'PUT' {
    if (this.config.provider === 'github') return 'PUT';
    return isCreate ? 'POST' : 'PUT';
  }

  /**
   * GitHub/Gitea: Use Contents API to create first file (auto-creates branch)
   */
  private async initializeGithubGiteaRepo(base64Content: string): Promise<void> {
    // Use Contents API to create .gitignore - this auto-creates the default branch
    this.log('Creating .gitignore via Contents API...');
    try {
      // Use configured branch, or let the platform create the default branch
      const method = this.contentsWriteMethod(true);
      const body: Record<string, unknown> = {
        message: 'Initial commit',
        content: base64Content,
      };
      if (this.config.branch) {
        body.branch = this.config.branch;
      }
      const data = await this.apiRequest<{ content: { sha: string } }>(method,
        `/repos/${this.config.repo}/contents/.gitignore`,
        body
      );
      this.log('Created .gitignore, sha:', data.content.sha);

      // If no branch was configured, detect the default branch now
      if (!this.config.branch) {
        const repoInfo = await this.apiRequest<RepoInfo>('GET', `/repos/${this.config.repo}`);
        if (repoInfo.default_branch) {
          this.config.branch = repoInfo.default_branch;
          this.log('Detected default branch:', this.config.branch);
        }
      }
    } catch (error) {
      console.error('[HybridGitSync] Error in initializeGithubGiteaRepo:', error);
      throw error;
    }
  }

  /**
   * GitLab: Commits API with actions array
   */
  private async initializeGitlabRepo(content: string): Promise<void> {
    await this.apiRequest('POST',
      `/projects/${this.gitlabProjectId()}/repository/commits`,
      {
        branch: this.config.branch,
        commit_message: 'Initial commit',
        actions: [{
          action: 'create',
          file_path: '.gitignore',
          content: content,
          encoding: 'text',
        }],
      }
    );
    this.log('GitLab: Created initial commit with .gitignore');
  }

  // ===== Git Data API Methods =====

  /**
   * Create a blob for a file content
   */
  private async createBlob(content: string | ArrayBuffer, isBinary: boolean): Promise<string> {
    const base64Content = isBinary
      ? this.encodeBase64Binary(content as ArrayBuffer)
      : this.encodeBase64Text(content as string);

    const data = await this.apiRequest<{ sha: string }>('POST',
      `/repos/${this.config.repo}/git/blobs`,
      { content: base64Content, encoding: 'base64' }
    );

    return data.sha;
  }

  /**
   * Create a tree with multiple entries.
   *
   * With `baseTree`, entries not listed are inherited from the base tree, so
   * a deletion must be expressed as an explicit entry with `sha: null` -
   * simply omitting the path leaves it in place.
   */
  private async createTree(
    items: Array<{ path: string; sha: string | null; mode?: string }>,
    baseTree?: string
  ): Promise<string> {
    const treeItems = items.map(item => ({
      path: item.path,
      mode: item.mode || '100644',
      type: 'blob' as const,
      sha: item.sha,
    }));

    const body: Record<string, unknown> = {
      tree: treeItems,
    };
    if (baseTree) {
      body.base_tree = baseTree;
    }

    const data = await this.apiRequest<{ sha: string }>('POST',
      `/repos/${this.config.repo}/git/trees`,
      body
    );

    return data.sha;
  }

  /**
   * Create a commit with the given tree
   */
  private async createCommit(
    message: string,
    treeSha: string,
    parentSha?: string
  ): Promise<string> {
    const body: Record<string, unknown> = {
      message,
      tree: treeSha,
    };
    if (parentSha) {
      body.parents = [parentSha];
    }

    const data = await this.apiRequest<{ sha: string }>('POST',
      `/repos/${this.config.repo}/git/commits`,
      body
    );

    return data.sha;
  }

  /**
   * Update branch reference to new commit
   */
  private async updateRef(branch: string, sha: string, isCreate: boolean = false): Promise<void> {
    if (isCreate) {
      await this.apiRequest('POST',
        `/repos/${this.config.repo}/git/refs`,
        { ref: `refs/heads/${branch}`, sha }
      );
    } else {
      await this.apiRequest('PATCH',
        `/repos/${this.config.repo}/git/refs/heads/${branch}`,
        { sha }
      );
    }
  }

  /**
   * Build commit message from template
   */
  private buildCommitMessage(): string {
    const now = new Date();
    const dateStr = now.toISOString().replace('T', ' ').substring(0, 19);
    return (this.config.commitMessage || 'vault backup: {{date}}')
      .replace('{{date}}', dateStr)
      .replace('{{path}}', 'batch');
  }

  /**
   * Execute promises with concurrency limit
   * Stops on first rejection and propagates the error
   */
  private async parallelLimit<T>(
    promises: Promise<T>[],
    limit: number
  ): Promise<T[]> {
    const results: T[] = [];
    const executing = new Set<Promise<void>>();

    for (const promise of promises) {
      const p = promise.then(result => {
        results.push(result);
        executing.delete(p);
      }).catch(err => {
        executing.delete(p);
        throw err;
      });
      executing.add(p);

      if (executing.size >= limit) {
        await Promise.race(executing);
      }
    }

    if (executing.size > 0) {
      await Promise.all(executing);
    }
    return results;
  }

  async pull(): Promise<SyncResult> {
    try {
      // Clean up orphaned temp files first
      await this.tempFileManager.cleanup();
      await this.tempFileManager.init();

      const remoteFiles = await this.listFilesRecursive('');
      const remoteMap = new Map<string, string>();
      for (const f of remoteFiles) remoteMap.set(f.path, f.sha);
      await this.loadGitAttributes(remoteMap);

      let pulled = 0;
      const skippedFiles: Array<{ path: string; size: number; reason: string }> = [];

      for (const file of remoteFiles) {
        // resolveLfs:false first so we can cheaply compare via pointer oid
        const remote = await this.getFile(file.path, { resolveLfs: false });
        if (!remote) continue;

        const isLfs = !!remote.lfs;
        const isBinary = isLfs || isBinaryFile(file.path);

        // Check if local file exists and differs
        let needUpdate = false;
        try {
          if (isLfs) {
            const localContent = await this.vault.adapter.readBinary(file.path);
            const localHash = await sha256Hex(localContent);
            needUpdate = localHash !== remote.lfs!.oid;
          } else if (isBinary) {
            const localContent = await this.vault.adapter.readBinary(file.path);
            needUpdate = localContent.byteLength !== (remote.content as ArrayBuffer).byteLength;
          } else {
            const localContent = await this.vault.adapter.read(file.path);
            if (localContent !== remote.content) {
              needUpdate = true;
            }
          }
        } catch {
          // File doesn't exist locally
          needUpdate = true;
        }

        if (!needUpdate) continue;

        if (isLfs) {
          if (this.lfsActive) {
            const bytes = await this.getLfsClient().download(remote.lfs!.oid, remote.lfs!.size);
            await this.tempFileManager.writeSafe(file.path, bytes);
            pulled++;
          } else {
            // Decision #1: write the pointer text and report it as skipped
            await this.tempFileManager.writeSafe(file.path, remote.content);
            skippedFiles.push({
              path: file.path,
              size: remote.lfs!.size,
              reason: t('file.lfsDisabledReason'),
            });
          }
          continue;
        }

        // Use safe write for atomic file operations
        await this.tempFileManager.writeSafe(file.path, remote.content);
        pulled++;
      }

      return {
        success: true,
        message: `Pulled ${pulled} file(s) from remote`,
        pulled,
        skipped: skippedFiles.length > 0 ? skippedFiles : undefined,
      };
    } catch (error) {
      return {
        success: false,
        message: `Pull failed: ${getErrorMessage(error)}`,
        error: toError(error),
      };
    }
  }

  async push(): Promise<SyncResult> {
    try {
      // Load sync state so the remote SHA cache stays consistent after push
      await this.stateManager.load();

      // Get remote file list with SHAs
      const remoteFiles = await this.listFilesRecursive('');
      const remoteMap = new Map<string, string>(); // path -> sha
      for (const f of remoteFiles) {
        remoteMap.set(f.path, f.sha);
      }
      await this.loadGitAttributes(remoteMap);

      // Get local file list
      const localFiles = await this.listLocalFiles('');
      this.log('Local files:', localFiles);
      this.log('Remote files:', remoteMap.size);
      let pushed = 0;
      const errors: string[] = [];
      const skippedFiles: Array<{ path: string; size: number; reason: string }> = [];

      // Upload new/modified files
      for (const localPath of localFiles) {
        if (this.shouldIgnore(localPath)) continue;

        try {
          const lfsTracked = this.isLfsPath(localPath);
          const isBinary = lfsTracked || isBinaryFile(localPath);
          const remoteSha = remoteMap.get(localPath);

          let localContent: string | ArrayBuffer;
          if (isBinary) {
            localContent = await this.vault.adapter.readBinary(localPath);
          } else {
            localContent = await this.vault.adapter.read(localPath);
          }

          // Decision #2: LFS-tracked + real bytes + LFS off → skip (never
          // raw-push real bytes for an LFS path). A local file that is still
          // pointer text round-trips as ordinary text.
          if (lfsTracked && !this.lfsActive) {
            const localText = typeof localContent === 'string'
              ? localContent
              : (localContent.byteLength <= 1024 ? new TextDecoder().decode(localContent) : null);
            const localPtr = localText ? parseLfsPointer(localText) : null;
            if (!localPtr) {
              skippedFiles.push({
                path: localPath,
                size: (localContent as ArrayBuffer).byteLength,
                reason: t('file.lfsDisabledReason'),
              });
              remoteMap.delete(localPath);
              continue;
            }
          }

          // Check if file needs update by comparing content
          if (remoteSha) {
            const remoteFile = await this.getFile(localPath, { resolveLfs: false });
            if (remoteFile) {
              let isSame: boolean;
              if (remoteFile.lfs) {
                const localHash = await sha256Hex(localContent);
                isSame = localHash === remoteFile.lfs.oid;
              } else if (isBinary) {
                isSame = (remoteFile.content as ArrayBuffer).byteLength === (localContent as ArrayBuffer).byteLength;
              } else {
                isSame = remoteFile.content === localContent;
              }
              if (isSame) {
                remoteMap.delete(localPath); // Mark as processed
                continue; // No change
              }
            }
          }

          this.log('Uploading:', localPath);
          const result = await this.putFile(localPath, localContent, remoteSha);
          this.stateManager.setFileState(localPath, result.contentHash);
          this.stateManager.setRemoteSha(localPath, result.sha);
          pushed++;
          remoteMap.delete(localPath); // Mark as processed
        } catch (e) {
          const errMsg = `${localPath}: ${getErrorMessage(e)}`;
          console.error('[HybridGitSync] Error:', errMsg);
          errors.push(errMsg);
        }
      }

      // Delete remote files that don't exist locally
      for (const [path, sha] of remoteMap) {
        if (this.shouldIgnore(path)) continue;
        try {
          await this.deleteFile(path, sha);
          this.stateManager.removeFileState(path);
          this.stateManager.removeRemoteSha(path);
          pushed++;
        } catch (e) {
          errors.push(`delete ${path}: ${getErrorMessage(e)}`);
        }
      }

      this.stateManager.setRepoId(this.buildRepoId());
      // Keep the cached HEAD in step with the tip this push produced (the
      // mirror/reset flow relies on the same baseline semantics as sync()).
      try {
        const headSha = await this.getBranchHeadSha();
        if (headSha) this.stateManager.setLastSyncHeadSha(headSha);
      } catch (error) {
        this.log('Failed to read post-push HEAD:', getErrorMessage(error));
      }
      await this.stateManager.save();

      if (errors.length > 0) {
        return {
          success: pushed > 0,
          message: `Pushed ${pushed} file(s), ${errors.length} error(s)`,
          pushed,
          skipped: skippedFiles.length > 0 ? skippedFiles : undefined,
          error: new Error(errors.join('\n')),
        };
      }

      return {
        success: true,
        message: `Pushed ${pushed} file(s) to remote`,
        pushed,
        skipped: skippedFiles.length > 0 ? skippedFiles : undefined,
      };
    } catch (error) {
      return {
        success: false,
        message: `Push failed: ${getErrorMessage(error)}`,
        error: toError(error),
      };
    }
  }

  async sync(): Promise<SyncResult> {
    try {
      let pulled = 0;
      let pushed = 0;
      let deleted = 0;
      const errors: string[] = [];
      const skippedFiles: Array<{ path: string; size: number; reason: string }> = [];

      // Step 0: Clean up orphaned temp files and initialize temp directory
      await this.tempFileManager.cleanup();
      await this.tempFileManager.init();

      // Step 1: Load sync state
      await this.stateManager.load();
      this.log('Last sync:', this.stateManager.getLastSyncTime());

      // Step 2: Get current remote file tree (single API call)
      let remoteMap: Map<string, string>;
      let currentHeadSha: string;
      try {
        const result = await this.getRemoteTree();
        remoteMap = result.tree;
        currentHeadSha = result.headSha;
        this.log('Remote files:', remoteMap.size);
      } catch (error) {
        // Network error or API error
        const errorMsg = getErrorMessage(error);
        this.logger.warn('Cannot reach remote, skipping sync:', errorMsg);
        return {
          success: false,
          message: `Cannot reach remote: ${errorMsg}`,
          error: toError(error),
        };
      }

      // Load .gitattributes before any shouldIgnore filtering (LFS patterns
      // also un-ignore .gitattributes itself in the default gitignore)
      await this.loadGitAttributes(remoteMap);

      // ===== Remote reset protection =====
      // An empty or rewritten remote combined with a non-empty local cache
      // means the repo was reset/recreated (or the vault was pointed at a
      // different repo). Cached files missing from the remote would then be
      // misread as "deleted remotely" and deleted locally - so abort before
      // computing any changes. Everything above this point is read-only, so
      // early returns here are safe.
      const cachedKnown = this.stateManager.getKnownFiles();
      const cachedRemoteShas = this.stateManager.getAllRemoteShas();
      const hasCachedFiles = cachedKnown.size > 0 || cachedRemoteShas.size > 0;
      const cachedHeadSha = this.stateManager.getLastSyncHeadSha();
      const repoId = this.buildRepoId();
      const cachedRepoId = this.stateManager.getRepoId();
      const repoIdChanged = !!cachedRepoId && cachedRepoId !== repoId;
      this.log('Cached files:', cachedKnown.size, '| Cached remote SHAs:', cachedRemoteShas.size, '| repoId match:', !repoIdChanged);

      // Remote file list empty while we have cached files: something is wrong
      if (remoteMap.size === 0 && hasCachedFiles) {
        if (currentHeadSha && cachedHeadSha && currentHeadSha !== cachedHeadSha) {
          // History advanced but every file was removed via commits - almost
          // always a deliberate wipe + rebuild. Ask the user instead of
          // silently skipping (and never propagate "deletions").
          return this.remoteResetResult();
        }
        console.warn('[HybridGitSync] Remote returned empty file list, skipping sync to prevent data loss');
        return {
          success: false,
          message: 'Remote returned empty file list. Skipping sync to prevent data loss.',
        };
      }

      // Remote history moved since last sync: before trusting the diff below,
      // verify the cached HEAD still exists in the remote lineage.
      if (hasCachedFiles && cachedHeadSha && currentHeadSha && cachedHeadSha !== currentHeadSha) {
        // Files recorded for a different repo -> cache is stale by definition
        // (skip the walk, ancestry would fail anyway). Otherwise walk only when
        // a cached file is missing from the remote - the dangerous signal;
        // when every cached file is still there the remote is just ahead.
        let needsVerification = repoIdChanged;
        if (!needsVerification) {
          for (const path of cachedKnown.keys()) {
            if (!remoteMap.has(path)) { needsVerification = true; break; }
          }
        }
        if (!needsVerification) {
          for (const path of cachedRemoteShas.keys()) {
            if (!remoteMap.has(path)) { needsVerification = true; break; }
          }
        }
        if (needsVerification) {
          const verdict = await this.checkRemoteHistory(cachedHeadSha, currentHeadSha);
          this.log('Remote history check:', verdict);
          if (verdict === 'reset') return this.remoteResetResult();

          if (verdict === 'unverifiable') {
            // Collect the cached paths that vanished from the remote - the
            // only signal that prompted this check.
            const missingCachedPaths = new Set<string>();
            for (const path of cachedKnown.keys()) {
              if (!remoteMap.has(path) && !this.shouldIgnore(path)) {
                missingCachedPaths.add(path);
              }
            }
            for (const path of cachedRemoteShas.keys()) {
              if (!remoteMap.has(path) && !this.shouldIgnore(path)) {
                missingCachedPaths.add(path);
              }
            }

            // Nothing vanished: the remote is merely ahead and every cached
            // path is still present, so the normal diff below is safe.
            if (missingCachedPaths.size === 0) {
              this.log('History unverifiable but no cached path is missing - proceeding');
            } else {
              // Ask the compare endpoint whether the range really removed
              // every missing path. Only a complete, ancestry-confirmed
              // answer lets the sync proceed; anything less stays
              // unverifiable.
              const removedPaths = await this.getRemovedPaths(cachedHeadSha, currentHeadSha);
              const unexplained = removedPaths
                ? [...missingCachedPaths].filter(path => !removedPaths.has(path))
                : null;

              if (!removedPaths || (unexplained && unexplained.length > 0)) {
                this.log('History unverifiable and the missing paths are not fully explained', {
                  missing: missingCachedPaths.size,
                  removed: removedPaths ? removedPaths.size : null,
                  unexplained: unexplained ? unexplained.length : null,
                });
                return {
                  success: false,
                  code: 'unverifiable',
                  message: t('sync.reset.unverifiable'),
                  error: new Error('Unable to verify remote history'),
                };
              }
              this.log('History unverifiable, but the compare API accounts for every missing path - proceeding', {
                missing: missingCachedPaths.size,
                removed: removedPaths.size,
              });
            }
          }
          // healthy: cached HEAD is an ancestor of the current tip, so the
          // deletions observed below are genuine - proceed normally
        }
        // History confirmed to be the same lineage (e.g. default branch was
        // renamed master -> main): adopt the current identity silently.
        if (repoIdChanged) {
          this.stateManager.setRepoId(repoId);
        }
      } else if (hasCachedFiles && repoIdChanged) {
        // Same HEAD as last sync means the cache is still valid - adopt the
        // current identity silently.
        this.stateManager.setRepoId(repoId);
      }

      // Step 4: Determine which remote files actually changed
      const changedRemoteFiles = new Set<string>();
      const newRemoteFiles = new Set<string>();
      const deletedRemoteFiles = new Set<string>();

      // Find new and modified remote files
      for (const [path, sha] of remoteMap) {
        if (this.shouldIgnore(path)) continue;
        const cachedSha = cachedRemoteShas.get(path);
        if (!cachedSha) {
          newRemoteFiles.add(path);
        } else if (cachedSha !== sha) {
          changedRemoteFiles.add(path);
        }
      }

      // Find deleted remote files
      for (const [path] of cachedRemoteShas) {
        if (!remoteMap.has(path) && !this.shouldIgnore(path)) {
          deletedRemoteFiles.add(path);
        }
      }

      this.log('Remote changes:', {
        new: newRemoteFiles.size,
        modified: changedRemoteFiles.size,
        deleted: deletedRemoteFiles.size,
      });

      // Step 4.5: Detect renames (SHA matching + commit API fallback)
      const renames: Map<string, string> = new Map(); // oldPath -> newPath

      // Phase 1: SHA-based matching (free, no API calls)
      // If a deleted file's SHA matches a new file's SHA, it's a rename with same content
      for (const deletedPath of deletedRemoteFiles) {
        const deletedSha = cachedRemoteShas.get(deletedPath);
        if (!deletedSha) continue;
        for (const newPath of newRemoteFiles) {
          if (renames.has(deletedPath)) break; // already matched
          const newSha = remoteMap.get(newPath);
          if (newSha === deletedSha) {
            renames.set(deletedPath, newPath);
          }
        }
      }

      // Phase 2: Commit API fallback (for renames with content changes)
      const unmatchedDeleted = [...deletedRemoteFiles].filter(p => !renames.has(p));
      const unmatchedNew = [...newRemoteFiles].filter(p => ![...renames.values()].includes(p));

      if (unmatchedDeleted.length > 0 && unmatchedNew.length > 0) {
        const lastHeadSha = this.stateManager.getLastSyncHeadSha();
        if (lastHeadSha && currentHeadSha) {
          this.log('Checking commit API for renames with content changes...');
          const renameInfos = await this.compareCommits(lastHeadSha, currentHeadSha);
          for (const info of renameInfos) {
            if (unmatchedDeleted.includes(info.fromPath) && unmatchedNew.includes(info.toPath)) {
              // Verify neither path is already matched
              if (!renames.has(info.fromPath) && ![...renames.values()].includes(info.toPath)) {
                renames.set(info.fromPath, info.toPath);
              }
            }
          }
        }
      }

      // Remove detected renames from delete/create sets
      for (const [oldPath, newPath] of renames) {
        deletedRemoteFiles.delete(oldPath);
        newRemoteFiles.delete(newPath);
        this.log(`Rename detected: ${oldPath} → ${newPath}`);
      }

      // Step 5: Get current local file list with content hash
      const localFiles = await this.listLocalFiles('');
      const localMap = new Map<string, string>(); // path -> content hash
      for (const path of localFiles) {
        try {
          if (this.isLfsPath(path)) {
            // LFS content identity is the sha256 of the real bytes
            const content = await this.vault.adapter.readBinary(path);
            localMap.set(path, await sha256Hex(content));
          } else if (isBinaryFile(path)) {
            const content = await this.vault.adapter.readBinary(path);
            localMap.set(path, await this.gitBlobSha1Binary(content));
          } else {
            const content = await this.vault.adapter.read(path);
            localMap.set(path, await this.gitBlobSha1(content));
          }
        } catch { /* skip files that can't be read */ }
      }
      this.log('Local files:', localMap.size);

      // Step 5.5: Apply renames locally (after localMap is built)
      for (const [oldPath, newPath] of renames) {
        if (localMap.has(oldPath)) {
          try {
            const abstractFile = this.vault.getAbstractFileByPath(oldPath);
            if (abstractFile) {
              await this.vault.rename(abstractFile, newPath);
              this.log(`Local rename: ${oldPath} → ${newPath}`);
            }
            // Update localMap to reflect the rename
            localMap.set(newPath, localMap.get(oldPath)!);
            localMap.delete(oldPath);
          } catch (error) {
            this.logger.warn(`Local rename failed for ${oldPath} → ${newPath}:`, error);
            // Fall back to delete + pull
            deletedRemoteFiles.add(oldPath);
            newRemoteFiles.add(newPath);
            renames.delete(oldPath);
          }
        }
      }

      // Step 6: Detect local changes
      this.log('Detecting changes...');
      this.log('Local map:', Array.from(localMap.entries()).slice(0, 5));
      this.log('Remote map:', Array.from(remoteMap.entries()).slice(0, 5));
      this.log('Cached remote SHAs:', Array.from(cachedRemoteShas.entries()).slice(0, 5));
      this.log('Stored files:', Array.from(this.stateManager.getKnownFiles().entries()).slice(0, 5));

      const actions = this.stateManager.detectChanges(localMap, remoteMap);

      this.log('Detected actions:', {
        push: actions.pushToRemote.length,
        pull: actions.pullFromRemote.length,
        deleteRemote: actions.deleteFromRemote.length,
        deleteLocal: actions.deleteFromLocal.length,
        conflicts: actions.conflicts.length,
        needsComparison: actions.needsContentComparison.length,
      });

      // Step 7: Merge remote changes into actions
      // New remote files that don't exist locally → pull
      for (const path of newRemoteFiles) {
        if (!localMap.has(path)) {
          if (!actions.pullFromRemote.includes(path)) {
            actions.pullFromRemote.push(path);
          }
        } else {
          // Exists on both sides - need content comparison
          if (!actions.needsContentComparison.includes(path)) {
            actions.needsContentComparison.push(path);
          }
        }
      }

      // Modified remote files → pull (or conflict if also modified locally)
      for (const path of changedRemoteFiles) {
        const localChanged = localMap.has(path) &&
          this.stateManager.getFileState(path) !== localMap.get(path);
        if (localChanged) {
          if (!actions.conflicts.includes(path)) {
            actions.conflicts.push(path);
          }
        } else {
          if (!actions.pullFromRemote.includes(path)) {
            actions.pullFromRemote.push(path);
          }
        }
      }

      // Deleted remote files → delete locally
      for (const path of deletedRemoteFiles) {
        if (localMap.has(path)) {
          const localChanged = this.stateManager.getFileState(path) !== localMap.get(path);
          if (localChanged) {
            if (!actions.conflicts.includes(path)) {
              actions.conflicts.push(path);
            }
          } else {
            if (!actions.deleteFromLocal.includes(path)) {
              actions.deleteFromLocal.push(path);
            }
          }
        }
      }

      // Step 8: Handle files that need content comparison (new on both sides)
      const isFirstSync = cachedRemoteShas.size === 0;
      for (const path of actions.needsContentComparison) {
        if (this.shouldIgnore(path)) continue;
        try {
          const isLfs = this.isLfsPath(path);
          const isBinary = isLfs || isBinaryFile(path);
          // resolveLfs:false — comparison only needs the pointer oid, never
          // the object itself
          const remoteFile = await this.getFile(path, { resolveLfs: false });
          if (!remoteFile) continue;

          let localContent: string | ArrayBuffer;
          let localHash: string;
          let remoteHash: string;

          if (isLfs) {
            localContent = await this.vault.adapter.readBinary(path);
            localHash = await sha256Hex(localContent);
            // remoteFile.lfs is the pointer meta; fall back to hashing the
            // raw content for unconverted files that merely match the pattern
            remoteHash = remoteFile.lfs
              ? remoteFile.lfs.oid
              : await sha256Hex(remoteFile.content as ArrayBuffer);
          } else if (isBinary) {
            localContent = await this.vault.adapter.readBinary(path);
            localHash = await this.gitBlobSha1Binary(localContent);
            remoteHash = await this.gitBlobSha1Binary(remoteFile.content as ArrayBuffer);
          } else {
            localContent = await this.vault.adapter.read(path);
            localHash = await this.gitBlobSha1(localContent);
            remoteHash = await this.gitBlobSha1(remoteFile.content as string);
          }

          // Compare by hash (works for both text and binary)
          if (localHash === remoteHash) {
            // Same content - no action needed, just update state.
            // For LFS the two state maps diverge: files[] holds the content
            // identity (sha256), remoteShas[] holds the pointer blob SHA.
            this.stateManager.setFileState(path, localHash);
            this.stateManager.setRemoteSha(path, remoteFile.sha);
            this.log('Same content on both sides:', path);
          } else {
            // Different content - check who changed
            const storedHash = this.stateManager.getFileState(path);
            if (storedHash) {
              if (storedHash === localHash) {
                // Local unchanged, remote changed → pull
                this.log('Remote changed, pulling:', path);
                actions.pullFromRemote.push(path);
              } else if (storedHash === remoteHash) {
                // Remote unchanged, local changed → push
                this.log('Local changed, pushing:', path);
                actions.pushToRemote.push(path);
              } else {
                // Both changed → conflict
                this.log('Both changed, conflict:', path);
                actions.conflicts.push(path);
              }
            } else if (isFirstSync) {
              // First sync with no baseline - use remote as source of truth
              this.log('First sync, using remote version:', path);
              actions.pullFromRemote.push(path);
            } else {
              // No stored hash, can't determine who changed → push local
              this.log('No baseline, pushing local:', path);
              actions.pushToRemote.push(path);
            }
          }
        } catch (e) {
          errors.push(`compare ${path}: ${getErrorMessage(e)}`);
        }
      }

      this.log('Actions:', {
        push: actions.pushToRemote.length,
        pull: actions.pullFromRemote.length,
        deleteRemote: actions.deleteFromRemote.length,
        deleteLocal: actions.deleteFromLocal.length,
        conflicts: actions.conflicts.length,
      });

      // Step 9: Pull new/modified remote files
      const smallFiles: string[] = [];

      for (const path of actions.pullFromRemote) {
        if (this.shouldIgnore(path)) continue;
        // Size is determined during download, so all files go through the same path
        smallFiles.push(path);
      }

      this.log('Files to pull:', smallFiles.length);

      // Download files in parallel (max 3)
      const pullPromises = smallFiles
        .map(async (path) => {
          try {
            // resolveLfs:false first — decide cheaply whether the object is
            // needed, and never download it just to compare
            const remoteFile = await this.getFile(path, { resolveLfs: false });
            if (!remoteFile) return;

            const isLfs = !!remoteFile.lfs;
            const isBinary = isLfs || isBinaryFile(path);
            let contentToWrite: string | ArrayBuffer;
            let contentHash: string;

            if (isLfs) {
              const ptr = remoteFile.lfs!;
              if (this.lfsActive) {
                contentToWrite = await this.getLfsClient().download(ptr.oid, ptr.size);
                contentHash = ptr.oid;
              } else {
                // Decision #1: leave the pointer text, report as skipped
                contentToWrite = remoteFile.content;
                contentHash = await this.gitBlobSha1(remoteFile.content as string);
                skippedFiles.push({
                  path,
                  size: ptr.size,
                  reason: t('file.lfsDisabledReason'),
                });
              }
            } else if (isBinary) {
              // May still need the large-file download_url path
              const full = remoteFile.content instanceof ArrayBuffer
                ? remoteFile
                : await this.getFile(path);
              if (!full) return;
              contentToWrite = full.content;
              contentHash = await this.gitBlobSha1Binary(full.content as ArrayBuffer);
            } else {
              contentToWrite = remoteFile.content;
              contentHash = await this.gitBlobSha1(remoteFile.content as string);
            }

            const contentSize = contentToWrite instanceof ArrayBuffer
              ? contentToWrite.byteLength
              : contentToWrite.length;
            this.log(`Processing ${path}: ${contentSize} bytes, binary: ${isBinary}, lfs: ${isLfs}`);

            // Use safe write for atomic file operations
            await this.tempFileManager.writeSafe(path, contentToWrite);

            this.stateManager.setFileState(path, contentHash);
            // Update cached remote SHA (pointer blob SHA for LFS)
            const remoteSha = remoteMap.get(path);
            if (remoteSha) {
              this.stateManager.setRemoteSha(path, remoteSha);
            }
            pulled++;
            this.log('Downloaded:', path);
          } catch (e) {
            const errMsg = `pull ${path}: ${getErrorMessage(e)}`;
            errors.push(errMsg);
            console.error('[HybridGitSync]', errMsg);
          }
        });

      // Execute in parallel with concurrency limit
      await this.parallelLimit(pullPromises, 3);

      // Step 10: Push changes using Git Data API with batch processing
      const filesToPush = actions.pushToRemote.filter(path => !this.shouldIgnore(path));
      const filesToDelete = actions.deleteFromRemote.filter(path => !this.shouldIgnore(path));

      // Track paths pushed/deleted during this sync so the remote SHA
      // cache (Step 13) is not overwritten with the pre-sync snapshot
      const pushedThisSync = new Set<string>();
      const deletedThisSync = new Set<string>();

      if (filesToPush.length > 0 || filesToDelete.length > 0) {
        try {
          // Step 10a: Calculate file sizes and check for large files
          const BATCH_SIZE_THRESHOLD = 100 * 1024 * 1024; // 100MB
          const filesWithSize: Array<{ path: string; size: number }> = [];

          for (const path of filesToPush) {
            try {
              // LFS files are exempt from the 100MB blob limit (issue #11) —
              // the committed payload is the ~130-byte pointer. They are
              // capped by lfsMaxFileSizeMB instead.
              if (this.isLfsPath(path)) {
                const bytes = await this.vault.adapter.readBinary(path);
                if (bytes.byteLength > this.lfsMaxBytes()) {
                  skippedFiles.push({
                    path,
                    size: bytes.byteLength,
                    reason: t('file.skippedLfsTooLargeReason', {
                      max: String(this.config.lfsMaxFileSizeMB ?? 500),
                    }),
                  });
                } else {
                  filesWithSize.push({ path, size: 130 });
                }
                continue;
              }

              const isBinary = isBinaryFile(path);
              let size: number;

              if (isBinary) {
                const content = await this.vault.adapter.readBinary(path);
                size = content.byteLength;
              } else {
                const content = await this.vault.adapter.read(path);
                size = new TextEncoder().encode(content).length;
              }

              if (size > 100 * 1024 * 1024) {
                skippedFiles.push({ path, size, reason: t('file.skippedLargeReason') });
              } else {
                filesWithSize.push({ path, size });
              }
            } catch (e) {
              errors.push(`size check ${path}: ${getErrorMessage(e)}`);
            }
          }

          // Step 10b: Split into batches based on total size (plus GitLab's
          // 100-actions-per-request cap on the Commits API)
          const maxActionsPerBatch = this.config.provider === 'gitlab' ? 100 : Infinity;
          const batches: Array<Array<{ path: string; size: number }>> = [];
          let currentBatch: Array<{ path: string; size: number }> = [];
          let currentBatchSize = 0;

          for (const file of filesWithSize) {
            if (currentBatch.length > 0 && (
              currentBatchSize + file.size > BATCH_SIZE_THRESHOLD ||
              currentBatch.length >= maxActionsPerBatch
            )) {
              batches.push(currentBatch);
              currentBatch = [];
              currentBatchSize = 0;
            }
            currentBatch.push(file);
            currentBatchSize += file.size;
          }
          if (currentBatch.length > 0) {
            batches.push(currentBatch);
          }

          this.log(`Split ${filesWithSize.length} files into ${batches.length} batches`);
          this.log(`Provider: ${this.config.provider}`);

          // Step 10c & 10d: Push files and handle deletions - route by provider
          if (this.config.provider === 'gitlab') {
            // GitLab: Use Commits API (supports batch with actions array)
            this.log('Using GitLab Commits API (batch)');

            for (let batchIndex = 0; batchIndex < batches.length; batchIndex++) {
              const batch = batches[batchIndex];
              this.log(`Processing batch ${batchIndex + 1}/${batches.length} (${batch.length} files)`);

              // Read file contents
              const filesWithContent: { path: string; content: string | ArrayBuffer; isBinary: boolean; contentHash: string }[] = [];
              for (const file of batch) {
                try {
                  const isBinary = isBinaryFile(file.path);
                  let content: string | ArrayBuffer;

                  if (isBinary) {
                    content = await this.vault.adapter.readBinary(file.path);
                  } else {
                    content = await this.vault.adapter.read(file.path);
                  }

                  const contentHash = isBinary
                    ? await this.gitBlobSha1Binary(content as ArrayBuffer)
                    : await this.gitBlobSha1(content as string);

                  filesWithContent.push({ path: file.path, content, isBinary, contentHash });
                } catch (e) {
                  errors.push(`read ${file.path}: ${getErrorMessage(e)}`);
                }
              }

              if (filesWithContent.length === 0 && filesToDelete.length === 0) continue;

              const commitMessage = this.buildCommitMessage();

              // For the last batch, include deletions
              const isLastBatch = batchIndex === batches.length - 1;
              const deletionsForBatch = isLastBatch ? filesToDelete : [];

              const result = await this.batchCommitWithCommitsApi(
                filesWithContent.map(f => ({ path: f.path, content: f.content, isBinary: f.isBinary })),
                commitMessage,
                deletionsForBatch
              );

              if (result.success) {
                for (const file of filesWithContent) {
                  this.stateManager.setFileState(file.path, file.contentHash);
                  // The pushed blob sha equals the content hash (git blob
                  // SHA) on all providers - cache it now so the next sync
                  // doesn't see a stale "remote changed"
                  this.stateManager.setRemoteSha(file.path, file.contentHash);
                  pushedThisSync.add(file.path);
                  pushed++;
                }
                if (isLastBatch) {
                  for (const path of filesToDelete) {
                    this.stateManager.removeFileState(path);
                    this.stateManager.removeRemoteSha(path);
                    deletedThisSync.add(path);
                    deleted++;
                  }
                }
                this.log(`Batch ${batchIndex + 1} complete (Commits API): ${filesWithContent.length} pushed, ${deletionsForBatch.length} deleted`);
              } else {
                errors.push(`batch ${batchIndex + 1}: ${result.error}`);
              }
            }
          } else if (this.config.provider === 'github') {
            // GitHub: Use Git Data API (batch commit)
            this.log('Using Git Data API (batch)');

            for (let batchIndex = 0; batchIndex < batches.length; batchIndex++) {
              const batch = batches[batchIndex];
              this.log(`Processing batch ${batchIndex + 1}/${batches.length} (${batch.length} files)`);

              // Read file contents
              const filesWithContent: {
                path: string;
                content: string | ArrayBuffer;
                isBinary: boolean;
                contentHash: string;
                remoteSha: string;
              }[] = [];
              const pendingLfs: Array<{ oid: string; size: number; data: ArrayBuffer; path: string }> = [];

              for (const file of batch) {
                try {
                  if (this.isLfsPath(file.path)) {
                    const bytes = await this.vault.adapter.readBinary(file.path);
                    const asText = bytes.byteLength <= 1024 ? new TextDecoder().decode(bytes) : null;
                    const existingPtr = asText ? parseLfsPointer(asText) : null;

                    if (existingPtr) {
                      // Decision #9: already a pointer — commit as-is
                      const pointerText = asText as string;
                      filesWithContent.push({
                        path: file.path,
                        content: pointerText,
                        isBinary: false,
                        contentHash: await this.gitBlobSha1(pointerText),
                        remoteSha: await this.gitBlobSha1(pointerText),
                      });
                      continue;
                    }

                    if (!this.lfsActive) {
                      skippedFiles.push({
                        path: file.path,
                        size: bytes.byteLength,
                        reason: t('file.lfsDisabledReason'),
                      });
                      continue;
                    }

                    const oid = await sha256Hex(bytes);
                    const pointerText = formatLfsPointer(oid, bytes.byteLength);
                    filesWithContent.push({
                      path: file.path,
                      content: pointerText,
                      isBinary: false,
                      contentHash: oid,
                      remoteSha: await this.gitBlobSha1(pointerText),
                    });
                    pendingLfs.push({ oid, size: bytes.byteLength, data: bytes, path: file.path });
                    continue;
                  }

                  const isBinary = isBinaryFile(file.path);
                  let content: string | ArrayBuffer;

                  if (isBinary) {
                    content = await this.vault.adapter.readBinary(file.path);
                  } else {
                    content = await this.vault.adapter.read(file.path);
                  }

                  const contentHash = isBinary
                    ? await this.gitBlobSha1Binary(content as ArrayBuffer)
                    : await this.gitBlobSha1(content as string);

                  filesWithContent.push({
                    path: file.path,
                    content,
                    isBinary,
                    contentHash,
                    remoteSha: contentHash,
                  });
                } catch (e) {
                  errors.push(`read ${file.path}: ${getErrorMessage(e)}`);
                }
              }

              if (filesWithContent.length === 0) continue;

              // LFS objects first (decision #10): a failed upload must never
              // leave a dangling pointer committed.
              //
              // A transfer failure is reported per file instead of failing
              // the whole sync: one unreachable object-storage endpoint must
              // not block unrelated notes from syncing. The file stays out
              // of the commit, so no pointer is ever left dangling.
              const lfsFailed = new Set<string>();
              for (const obj of pendingLfs) {
                try {
                  await this.getLfsClient().upload(obj.oid, obj.size, obj.data);
                } catch (e) {
                  lfsFailed.add(obj.path);
                  const reason = getErrorMessage(e);
                  this.logger.warn(`LFS upload failed for ${obj.path}:`, reason);
                  skippedFiles.push({
                    path: obj.path,
                    size: obj.size,
                    reason: t('file.lfsUploadFailedReason', { message: reason }),
                  });
                }
              }
              const commitItems = filesWithContent.filter(f => !lfsFailed.has(f.path));
              if (commitItems.length === 0) continue;

              const commitMessage = this.buildCommitMessage();

              const result = await this.batchCommitWithGitDataApi(
                commitItems.map(f => ({ path: f.path, content: f.content, isBinary: f.isBinary })),
                commitMessage
              );

              if (result.success) {
                for (const file of commitItems) {
                  this.stateManager.setFileState(file.path, file.contentHash);
                  this.stateManager.setRemoteSha(file.path, file.remoteSha);
                  pushedThisSync.add(file.path);
                  pushed++;
                }
                this.log(`Batch ${batchIndex + 1} complete (Git Data API): ${commitItems.length} files pushed`);
              } else {
                errors.push(`batch ${batchIndex + 1}: ${result.error}`);
              }
            }

            // GitHub: Handle deletions separately with Git Data API
            if (filesToDelete.length > 0) {
              this.log(`Processing ${filesToDelete.length} file deletions`);
              try {
                await this.deletePathsViaGitDataApi(filesToDelete);

                // Only touch the cache after the commit actually landed
                for (const path of filesToDelete) {
                  this.stateManager.removeFileState(path);
                  this.stateManager.removeRemoteSha(path);
                  deletedThisSync.add(path);
                  deleted++;
                }

                this.log(`Deletion complete (Git Data API): ${deleted} files deleted`);
              } catch (e) {
                errors.push(`delete commit: ${getErrorMessage(e)}`);
              }
            }
          } else {
            // Gitea: Use Contents API (one file at a time)
            this.log('Using Contents API (sequential)');

            for (let batchIndex = 0; batchIndex < batches.length; batchIndex++) {
              const batch = batches[batchIndex];
              this.log(`Processing batch ${batchIndex + 1}/${batches.length} (${batch.length} files)`);

              // Read file contents
              const filesWithContent: { path: string; content: string | ArrayBuffer; isBinary: boolean; contentHash: string }[] = [];
              for (const file of batch) {
                try {
                  const isBinary = isBinaryFile(file.path);
                  let content: string | ArrayBuffer;

                  if (isBinary) {
                    content = await this.vault.adapter.readBinary(file.path);
                  } else {
                    content = await this.vault.adapter.read(file.path);
                  }

                  const contentHash = isBinary
                    ? await this.gitBlobSha1Binary(content as ArrayBuffer)
                    : await this.gitBlobSha1(content as string);

                  filesWithContent.push({ path: file.path, content, isBinary, contentHash });
                } catch (e) {
                  errors.push(`read ${file.path}: ${getErrorMessage(e)}`);
                }
              }

              if (filesWithContent.length === 0) continue;

              const commitMessage = this.buildCommitMessage();

              const result = await this.uploadFilesWithContentsApi(
                filesWithContent.map(f => ({ path: f.path, content: f.content, isBinary: f.isBinary })),
                commitMessage
              );

              if (result.success) {
                for (const file of filesWithContent) {
                  this.stateManager.setFileState(file.path, file.contentHash);
                  this.stateManager.setRemoteSha(file.path, file.contentHash);
                  pushedThisSync.add(file.path);
                  pushed++;
                }
                this.log(`Batch ${batchIndex + 1} complete (Contents API): ${filesWithContent.length} files pushed`);
              } else {
                errors.push(`batch ${batchIndex + 1}: ${result.error}`);
              }
            }

            // Gitea: Handle deletions with Contents API
            if (filesToDelete.length > 0) {
              this.log(`Processing ${filesToDelete.length} file deletions`);
              for (const path of filesToDelete) {
                try {
                  const fileData = await this.apiRequest<{ sha: string }>(
                    'GET',
                    this.contentsPath(path)
                  );
                  await this.deleteFile(path, fileData.sha);
                  this.stateManager.removeFileState(path);
                  this.stateManager.removeRemoteSha(path);
                  deletedThisSync.add(path);
                  deleted++;
                } catch (e) {
                  errors.push(`delete ${path}: ${getErrorMessage(e)}`);
                }
              }
              this.log(`Deletion complete (Contents API): ${deleted} files deleted`);
            }
          }

          this.log(`Push complete: ${pushed} files pushed, ${deleted} files deleted`);
        } catch (e) {
          const errMsg = `batch push: ${getErrorMessage(e)}`;
          errors.push(errMsg);
          console.error('[HybridGitSync]', errMsg);
        }
      }

      // Step 12: Delete files that were deleted remotely
      const dirsToPrune = new Set<string>();
      for (const path of actions.deleteFromLocal) {
        if (this.shouldIgnore(path)) continue;
        try {
          await this.vault.adapter.remove(path);
          this.stateManager.removeFileState(path);
          deleted++;
          this.log('Deleted locally:', path);

          // A remotely deleted directory becomes a set of deleted files.
          // Remember its parents so folders that end up empty can be removed
          // too - otherwise the local vault keeps an empty shell that the
          // remote no longer has.
          let dir = path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '';
          while (dir) {
            dirsToPrune.add(dir);
            dir = dir.includes('/') ? dir.slice(0, dir.lastIndexOf('/')) : '';
          }
        } catch (e) {
          errors.push(`delete local ${path}: ${getErrorMessage(e)}`);
        }
      }

      // Prune deepest directories first so nested empty folders collapse in
      // one pass. Only directories that contained deleted files are
      // considered; unrelated empty folders are left alone.
      const pruneOrder = [...dirsToPrune].sort(
        (a, b) => b.split('/').length - a.split('/').length || b.localeCompare(a)
      );
      for (const dir of pruneOrder) {
        try {
          // Obsidian's directory listing can lag behind adapter.remove()
          // within the same sync, so give the watcher a few chances to
          // catch up before deciding the folder is not empty.
          let empty = false;
          for (let attempt = 0; attempt < 3; attempt++) {
            const listing = await this.vault.adapter.list(dir);
            if (listing.files.length === 0 && listing.folders.length === 0) {
              empty = true;
              break;
            }
            if (attempt < 2) {
              await new Promise<void>(resolve => window.setTimeout(resolve, 100));
            }
          }
          if (!empty) {
            // Still holds files that are not part of this sync - keep it.
            this.log('Directory still has entries, keeping:', dir);
            continue;
          }

          // recursive:true is required: the desktop adapter maps rmdir to
          // fs.rm, which refuses a directory when recursive is false
          // ("Path is a directory: rm returned EISDIR"). The folder was
          // verified empty immediately above, so nothing else is removed.
          await this.vault.adapter.rmdir(dir, true);
          this.log('Removed empty directory:', dir);
        } catch (e) {
          const msg = getErrorMessage(e);
          if (/ENOENT|no such file/i.test(msg)) {
            this.log('Directory already gone:', dir);
          } else {
            this.logger.warn('Failed to remove empty directory', dir, msg);
          }
        }
      }

      // Step 13: Cache remote SHAs for next sync
      // remoteMap is a pre-sync snapshot, so override files pushed during
      // this sync with their new blob SHAs and drop files deleted during
      // this sync - otherwise the next sync would see a stale "remote
      // changed" and could report false conflicts.
      // Use getRemoteSha (not getFileState): for LFS paths files[] holds the
      // content identity (sha256) while remoteShas[] holds the pointer blob SHA.
      const remoteShas: Record<string, string> = {};
      for (const [path, sha] of remoteMap) {
        remoteShas[path] = sha;
      }
      for (const path of pushedThisSync) {
        const sha = this.stateManager.getRemoteSha(path);
        if (sha) remoteShas[path] = sha;
      }
      for (const path of deletedThisSync) {
        delete remoteShas[path];
      }
      this.stateManager.setAllRemoteShas(remoteShas);

      // Record the real post-write tip. currentHeadSha was captured in Step 2
      // and predates this sync's own commits, so storing it leaves the next
      // sync checking ancestry against a generation that may sit on a merged
      // side branch. Only pay for the extra request when the sync wrote to
      // the remote; otherwise the snapshot is still the current tip.
      let syncedHeadSha = currentHeadSha;
      if (pushedThisSync.size > 0 || deletedThisSync.size > 0) {
        try {
          const freshHead = await this.getBranchHeadSha();
          if (freshHead) syncedHeadSha = freshHead;
        } catch (error) {
          this.log('Failed to read post-sync HEAD, keeping pre-sync value:', getErrorMessage(error));
        }
      }
      this.stateManager.setLastSyncHeadSha(syncedHeadSha);

      // Step 14: Save sync state
      this.stateManager.setRepoId(this.buildRepoId());
      await this.stateManager.save();

      // Surface the individual failures - the user-facing summary only has a
      // count, and the memory log is the only place the details can be read
      // afterwards ("View logs").
      if (errors.length > 0) {
        this.logger.error(`Sync completed with ${errors.length} error(s):\n${errors.join('\n')}`);
      }

      // Build message using i18n
      let message: string;
      const params = { pulled, pushed, deleted };
      if (actions.conflicts.length > 0) {
        message = t('sync.completed.withConflicts', { ...params, conflicts: actions.conflicts.length });
      } else if (errors.length > 0) {
        message = t('sync.completed.withErrors', { ...params, errors: errors.length });
      } else {
        message = t('sync.completed', params);
      }

      return {
        success: errors.length === 0 && actions.conflicts.length === 0,
        message,
        pulled,
        pushed,
        skipped: skippedFiles.length > 0 ? skippedFiles : undefined,
        conflicts: actions.conflicts,
        error: errors.length > 0 ? new Error(errors.join('\n')) : undefined,
      };
    } catch (error) {
      return {
        success: false,
        message: t('sync.failed', { message: getErrorMessage(error) }),
        error: toError(error),
      };
    }
  }

  async status(): Promise<SyncStatus> {
    try {
      const remoteFiles = await this.listFilesRecursive('');
      const remoteMap = new Map<string, string>();
      for (const f of remoteFiles) {
        remoteMap.set(f.path, f.sha);
      }

      const localFiles = await this.listLocalFiles('');
      const changedFiles: FileChange[] = [];

      for (const localPath of localFiles) {
        if (this.shouldIgnore(localPath)) continue;

        const remoteSha = remoteMap.get(localPath);
        if (!remoteSha) {
          changedFiles.push({ path: localPath, status: 'added' });
        } else {
          const isLfs = this.isLfsPath(localPath);
          const isBinary = isLfs || isBinaryFile(localPath);
          const remoteFile = await this.getFile(localPath, { resolveLfs: false });
          if (remoteFile) {
            let isSame: boolean;
            if (remoteFile.lfs) {
              const localContent = await this.vault.adapter.readBinary(localPath);
              isSame = (await sha256Hex(localContent)) === remoteFile.lfs.oid;
            } else if (isBinary) {
              const localContent = await this.vault.adapter.readBinary(localPath);
              isSame = (remoteFile.content as ArrayBuffer).byteLength === localContent.byteLength;
            } else {
              const localContent = await this.vault.adapter.read(localPath);
              isSame = remoteFile.content === localContent;
            }
            if (!isSame) {
              changedFiles.push({ path: localPath, status: 'modified' });
            }
          }
          remoteMap.delete(localPath);
        }
      }

      // Remaining remote files are deletions
      for (const path of remoteMap.keys()) {
        if (!this.shouldIgnore(path)) {
          changedFiles.push({ path, status: 'deleted' });
        }
      }

      return {
        ahead: changedFiles.length,
        behind: 0,
        changedFiles,
        branch: this.config.branch,
        hasConflicts: false,
      };
    } catch {
      return {
        ahead: 0,
        behind: 0,
        changedFiles: [],
        branch: this.config.branch,
        hasConflicts: false,
      };
    }
  }

  dispose(): void {
    // Nothing to dispose
  }

  /**
   * Get the sync state manager (for conflict resolution)
   */
  getStateManager(): SyncStateManager {
    return this.stateManager;
  }

  /** Get the current branch (may be auto-corrected) */
  getBranch(): string {
    return this.config.branch;
  }

  // ===== File operations =====

  /**
   * Decode base64 to ArrayBuffer (for binary files)
   */
  private decodeBase64Binary(base64: string): ArrayBuffer {
    // GitHub's Contents API wraps base64 with newlines — atob rejects
    // whitespace in some runtimes, so strip it first
    const binaryStr = atob(base64.replace(/\s/g, ''));
    const bytes = new Uint8Array(binaryStr.length);
    for (let i = 0; i < binaryStr.length; i++) {
      bytes[i] = binaryStr.charCodeAt(i);
    }
    return bytes.buffer;
  }

  /**
   * Decode base64 to UTF-8 string (for text files)
   */
  private decodeBase64Text(base64: string): string {
    const binaryStr = atob(base64.replace(/\s/g, ''));
    const bytes = new Uint8Array(binaryStr.length);
    for (let i = 0; i < binaryStr.length; i++) {
      bytes[i] = binaryStr.charCodeAt(i);
    }
    return new TextDecoder('utf-8').decode(bytes);
  }

  /**
   * Encode ArrayBuffer to base64 (for binary files)
   */
  private encodeBase64Binary(buffer: ArrayBuffer): string {
    const bytes = new Uint8Array(buffer);
    let binaryStr = '';
    for (let i = 0; i < bytes.length; i++) {
      binaryStr += String.fromCharCode(bytes[i]);
    }
    return btoa(binaryStr);
  }

  /**
   * Encode UTF-8 string to base64 (for text files)
   */
  private encodeBase64Text(str: string): string {
    const bytes = new TextEncoder().encode(str);
    let binaryStr = '';
    for (let i = 0; i < bytes.length; i++) {
      binaryStr += String.fromCharCode(bytes[i]);
    }
    return btoa(binaryStr);
  }

  async getFile(
    path: string,
    opts?: { resolveLfs?: boolean }
  ): Promise<{ content: string | ArrayBuffer; sha: string; lfs?: LfsPointer } | null> {
    try {
      if (this.config.provider === 'gitlab') {
        return await this.getGitlabFile(path);
      }

      const data = await this.apiRequest<GitHubFileContent>('GET',
        `${this.contentsPath(path)}?ref=${encodeURIComponent(this.config.branch)}`
      );
      if (data.type !== 'file') return null;

      const isBinary = isBinaryFile(path);
      let content: string | ArrayBuffer;

      // For empty files, return immediately (avoids download_url throwing on empty response)
      if (data.size === 0) {
        content = isBinary ? new ArrayBuffer(0) : '';
      } else if (!data.content && data.sha && this.config.provider === 'github') {
        this.log('Large file detected (>1MB), fetching Git blob:', path, 'sha:', data.sha);
        const startTime = Date.now();
        try {
          const timeoutMs = 2 * 60 * 1000;
          const blobPromise = this.apiRequest<ArrayBuffer>(
            'GET',
            `/repos/${this.config.repo}/git/blobs/${data.sha}`,
            undefined,
            { raw: true }
          );
          const timeoutPromise = new Promise<never>((_, reject) => {
            window.setTimeout(() => {
              this.log(`Blob download timeout after ${timeoutMs}ms for: ${path}`);
              reject(new Error(`Download timeout after ${timeoutMs / 1000} seconds`));
            }, timeoutMs);
          });
          const raw = await Promise.race([blobPromise, timeoutPromise]);
          const elapsed = Date.now() - startTime;
          this.log(`Downloaded blob for ${path} in ${elapsed}ms (${raw.byteLength} bytes)`);
          content = isBinary ? raw : new TextDecoder('utf-8').decode(raw);
        } catch (blobError) {
          this.log('Git blob API failed, falling back to download_url:', blobError);
          if (!data.download_url) {
            throw blobError;
          }
          content = await this.downloadViaUrl(data.download_url, path, isBinary);
        }
      } else if (!data.content && data.download_url) {
        content = await this.downloadViaUrl(data.download_url, path, isBinary);
      } else if (data.encoding === 'base64') {
        try {
          if (isBinary) {
            content = this.decodeBase64Binary(data.content);
          } else {
            content = this.decodeBase64Text(data.content);
          }
        } catch {
          console.warn('[HybridGitSync] Base64 decode failed for:', path, '- using raw content');
          content = data.content;
        }
      } else {
        content = data.content;
      }

      // Git LFS pointer detection (GitHub only). A pointer is ~130 bytes, so
      // the Contents API returns it inline even for "binary" extensions —
      // without this check the pointer text would be written into the vault.
      if (this.config.provider === 'github') {
        let candidateText: string | null = null;
        if (typeof content === 'string') {
          candidateText = content;
        } else if (content.byteLength <= 1024) {
          candidateText = new TextDecoder().decode(content);
        }
        const ptr = candidateText ? parseLfsPointer(candidateText) : null;
        if (ptr) {
          if (opts?.resolveLfs === false || !this.lfsActive) {
            // Caller wants the pointer itself, or LFS is disabled: return the
            // pointer text (decision #1) so the caller can report/skip it.
            return { content: candidateText as string, sha: data.sha, lfs: ptr };
          }
          const bytes = await this.getLfsClient().download(ptr.oid, ptr.size);
          return { content: bytes, sha: data.sha, lfs: ptr };
        }
      }

      return { content, sha: data.sha };
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      if (message.includes('404')) return null;
      throw error;
    }
  }

  /**
   * Fallback: Download a file using GitHub/GitLab/Gitea/Gitee download_url
   */
  private async downloadViaUrl(downloadUrlStr: string, path: string, isBinary: boolean): Promise<string | ArrayBuffer> {
    this.log('Using download_url:', path);
    const startTime = Date.now();
    try {
      const downloadUrl = encodeURI(downloadUrlStr);

      const fetchWithTimeout = async (headers: Record<string, string>): Promise<RequestUrlResponse> => {
        const timeoutMs = 2 * 60 * 1000;
        const downloadPromise = requestUrl({
          url: downloadUrl,
          method: 'GET',
          headers,
          throw: false,
        });
        const timeoutPromise = new Promise<never>((_, reject) => {
          window.setTimeout(() => {
            this.log(`Download timeout after ${timeoutMs}ms for: ${path}`);
            reject(new Error(`Download timeout after ${timeoutMs / 1000} seconds`));
          }, timeoutMs);
        });
        return await Promise.race([downloadPromise, timeoutPromise]);
      };

      // Try unauthenticated first (avoids raw.githubusercontent.com 404 with fine-grained PATs
      // and works for public repos without token issues)
      let response = await fetchWithTimeout({});

      // If unauthenticated fails with 401, 403, or 404, retry with auth header if token is available
      if ((response.status === 401 || response.status === 403 || response.status === 404) &&
          this.config.token && !downloadUrl.includes('token=')) {
        const authScheme = (this.config.provider === 'gitlab' || this.config.provider === 'gitee') ? 'Bearer' : 'token';
        this.log(`download_url unauthenticated request returned status ${response.status}, retrying with ${authScheme} auth`);
        response = await fetchWithTimeout({
          'Authorization': `${authScheme} ${this.config.token}`,
        });
      }

      const elapsed = Date.now() - startTime;
      this.log(`Download completed in ${elapsed}ms, status:`, response.status);

      if (response.status >= 400) {
        throw new Error(`Download failed with status ${response.status}: ${path}`);
      }
      const responseSize = response.arrayBuffer?.byteLength || response.text?.length || 0;
      if (responseSize === 0) {
        throw new Error('Download response is empty');
      }
      return isBinary ? response.arrayBuffer : response.text;
    } catch (downloadError) {
      const elapsed = Date.now() - startTime;
      console.error(`[HybridGitSync] Download failed for ${path} after ${elapsed}ms:`, downloadError);
      throw new Error(`Failed to download large file: ${getErrorMessage(downloadError)}`);
    }
  }

  /**
   * GitLab: file content + blob SHA from the Repository Files API.
   * Falls back to the /raw endpoint when the JSON response truncates
   * inline content (GitLab caps it at ~1MB).
   */
  private async getGitlabFile(path: string): Promise<{ content: string | ArrayBuffer; sha: string } | null> {
    const projectId = this.gitlabProjectId();
    const encodedPath = encodeURIComponent(path);
    const isBinary = isBinaryFile(path);

    const data = await this.apiRequest<GitLabFileContent>('GET',
      `/projects/${projectId}/repository/files/${encodedPath}?ref=${encodeURIComponent(this.config.branch)}`
    );

    let content: string | ArrayBuffer;
    // Estimated decoded length of the inline base64 content (complete = size)
    const decodedLength = data.content ? (data.content.length * 3) / 4 : 0;
    if (!data.content || (data.size !== undefined && data.size > decodedLength)) {
      const raw = await this.apiRequest<ArrayBuffer>('GET',
        `/projects/${projectId}/repository/files/${encodedPath}/raw?ref=${encodeURIComponent(this.config.branch)}`,
        undefined, { raw: true }
      );
      content = isBinary ? raw : new TextDecoder('utf-8').decode(raw);
    } else if (isBinary) {
      content = this.decodeBase64Binary(data.content);
    } else {
      content = this.decodeBase64Text(data.content);
    }

    return { content, sha: data.blob_id || '' };
  }

  /**
   * Upload files using Git Data API (batch commit)
   * Creates blobs, builds tree, commits, and updates ref in one atomic operation.
   * Falls back to Contents API if Git Data API is not supported (e.g. Gitea).
   *
   * @returns { success, error? } - error indicates fallback should be tried
   */
  private async batchCommitWithGitDataApi(
    files: { path: string; content: string | ArrayBuffer; isBinary: boolean }[],
    commitMessage: string
  ): Promise<{ success: boolean; error?: string }> {
    try {
      this.log('batchCommitWithGitDataApi: starting with', files.length, 'files');

      // Step 1: Get current tree hash (null for empty repo)
      let baseTreeSha: string | null = null;
      let parentSha: string | undefined;
      try {
        const refData = await this.apiRequest<{ object: { sha: string } }>(
          'GET', `/repos/${this.config.repo}/git/refs/heads/${this.config.branch}`
        );
        parentSha = refData.object.sha;
        const commitData = await this.apiRequest<{ tree: { sha: string } }>(
          'GET', `/repos/${this.config.repo}/git/commits/${parentSha}`
        );
        baseTreeSha = commitData.tree.sha;
        this.log('batchCommitWithGitDataApi: got base tree', baseTreeSha);
      } catch (e: unknown) {
        const msg = e instanceof Error ? e.message : String(e);
        if (msg.includes('404') || msg.includes('409')) {
          baseTreeSha = null;
          parentSha = undefined;
          this.log('batchCommitWithGitDataApi: empty repo (no base tree)');
        } else {
          this.log('batchCommitWithGitDataApi: error getting base tree:', msg);
          throw e;
        }
      }

      // Step 2: Create blobs for all files in parallel
      this.log('batchCommitWithGitDataApi: creating blobs...');
      const blobPromises = files.map(async (file) => {
        const blobSha = await this.createBlob(file.content, file.isBinary);
        return { path: file.path, sha: blobSha };
      });
      const blobResults = await this.parallelLimit(blobPromises, 5);
      this.log('batchCommitWithGitDataApi: created', blobResults.length, 'blobs');

      // Step 3: Build tree entries
      const treeEntries = blobResults.map((blob) => ({
        path: blob.path,
        mode: '100644' as const,
        type: 'blob' as const,
        sha: blob.sha,
      }));

      // Step 4: Create tree (with base tree if available)
      this.log('batchCommitWithGitDataApi: creating tree...');
      const tree = await this.createTree(treeEntries, baseTreeSha || undefined);
      this.log('batchCommitWithGitDataApi: created tree', tree);

      // If tree is unchanged from base tree, avoid creating an empty commit
      if (baseTreeSha && tree === baseTreeSha) {
        this.log('batchCommitWithGitDataApi: tree unchanged from base tree, skipping commit');
        return { success: true };
      }

      // Step 5: Create commit
      this.log('batchCommitWithGitDataApi: creating commit...');
      const commit = await this.createCommit(commitMessage, tree, parentSha);
      this.log('batchCommitWithGitDataApi: created commit', commit);

      // Step 6: Update ref (create or update)
      const branch = this.config.branch;
      const isCreate = !parentSha;
      await this.updateRef(branch, commit, isCreate);
      this.log('batchCommitWithGitDataApi: updated ref');

      return { success: true };
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e);
      const stack = e instanceof Error ? e.stack : '';
      this.log('batchCommitWithGitDataApi: failed with error:', msg);
      if (stack) {
        this.log('batchCommitWithGitDataApi: stack:', stack.substring(0, 500));
      }
      return { success: false, error: msg };
    }
  }

  /**
   * Delete remote paths in a single GitHub Git Data API commit.
   *
   * The create-tree endpoint inherits every entry that is not listed in the
   * `tree` array from `base_tree`. Re-listing the survivors therefore keeps
   * the deleted files alive; each deletion must be sent as an explicit entry
   * with `sha: null`.
   */
  private async deletePathsViaGitDataApi(
    paths: string[]
  ): Promise<string> {
    // Resolve the tip now, not the pre-batch snapshot: the file batches in
    // this same sync have already advanced the branch, and committing on top
    // of the old tip would drop those pushed files.
    const parentCommitSha = await this.getBranchHeadSha();
    if (!parentCommitSha) {
      throw new Error('Branch HEAD is unknown, cannot delete files');
    }

    // base_tree expects a tree object - resolve the commit's tree SHA
    const commitData = await this.apiRequest<{ tree?: { sha?: string } }>('GET',
      `/repos/${this.config.repo}/git/commits/${parentCommitSha}`
    );
    const baseTreeSha = commitData?.tree?.sha;
    if (!baseTreeSha) {
      throw new Error('Unable to resolve the base tree SHA for deletion');
    }

    const treeSha = await this.createTree(
      paths.map(path => ({ path, sha: null })),
      baseTreeSha
    );
    const commitSha = await this.createCommit(
      this.buildCommitMessage(),
      treeSha,
      parentCommitSha
    );
    await this.updateRef(this.config.branch, commitSha);
    this.log(`deletePathsViaGitDataApi: deleted ${paths.length} path(s) in commit ${commitSha}`);
    return commitSha;
  }

  /**
   * Upload files using Contents API (one file at a time)
   * Fallback when Git Data API is not supported.
   */
  private async uploadFilesWithContentsApi(
    files: { path: string; content: string | ArrayBuffer; isBinary: boolean }[],
    commitMessage: string
  ): Promise<{ success: boolean; error?: string }> {
    try {
      for (const file of files) {
        let existingSha: string | undefined;
        try {
          const existing = await this.apiRequest<{ sha: string }>(
            'GET',
            this.contentsPath(file.path),
            undefined,
            { silentNotFound: true }
          );
          existingSha = existing.sha;
        } catch {
          existingSha = undefined;
        }

        const body: Record<string, unknown> = {
          message: commitMessage,
          content: file.isBinary
            ? this.encodeBase64Binary(file.content as ArrayBuffer)
            : this.encodeBase64Text(file.content as string),
          branch: this.config.branch,
        };
        if (existingSha) {
          body.sha = existingSha;
        }

        const method = this.contentsWriteMethod(!existingSha);
        await this.apiRequest(method, this.contentsPath(file.path), body);
      }
      return { success: true };
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e);
      return { success: false, error: msg };
    }
  }

  /**
   * Upload/delete files using GitLab Commits API (batch with actions array)
   * Supports create, update, and delete in a single commit.
   */
  private async batchCommitWithCommitsApi(
    files: { path: string; content: string | ArrayBuffer; isBinary: boolean }[],
    commitMessage: string,
    filesToDelete: string[] = []
  ): Promise<{ success: boolean; error?: string }> {
    try {
      const projectId = this.gitlabProjectId();
      const actions: Array<Record<string, unknown>> = [];

      // Add create/update actions
      for (const file of files) {
        // Check if file exists to determine action type
        const encodedFilePath = encodeURIComponent(file.path);
        let action = 'create';
        try {
          await this.apiRequest('GET',
            `/projects/${projectId}/repository/files/${encodedFilePath}?ref=${encodeURIComponent(this.config.branch)}`,
            undefined,
            { silentNotFound: true }
          );
          action = 'update';
        } catch {
          action = 'create';
        }

        actions.push({
          action,
          file_path: file.path,
          content: file.isBinary
            ? this.encodeBase64Binary(file.content as ArrayBuffer)
            : file.content,
          encoding: file.isBinary ? 'base64' : 'text',
        });
      }

      // Add delete actions
      for (const path of filesToDelete) {
        actions.push({
          action: 'delete',
          file_path: path,
        });
      }

      if (actions.length === 0) {
        return { success: true };
      }

      await this.apiRequest('POST',
        `/projects/${projectId}/repository/commits`,
        {
          branch: this.config.branch,
          commit_message: commitMessage,
          actions,
        }
      );

      return { success: true };
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e);
      return { success: false, error: msg };
    }
  }

  /**
   * Upload a single file. Returns both the git blob SHA (for remoteShas) and
   * the content identity hash (for files[]) — they diverge for LFS paths
   * (pointer blob SHA vs sha256 of the real bytes) and are equal otherwise.
   */
  async putFile(
    path: string,
    content: string | ArrayBuffer,
    sha?: string
  ): Promise<{ sha: string; contentHash: string }> {
    // Git LFS: real bytes go to the LFS object store, the pointer is committed
    if (this.isLfsPath(path)) {
      return await this.putLfsFile(path, content, sha);
    }

    const isBinary = content instanceof ArrayBuffer;
    const commitMessage = this.buildCommitMessage().replace('{{path}}', path);

    if (this.config.provider === 'gitlab') {
      // GitLab: Commits API with a single action (no CAS needed)
      await this.apiRequest('POST',
        `/projects/${this.gitlabProjectId()}/repository/commits`,
        {
          branch: this.config.branch,
          commit_message: commitMessage,
          actions: [{
            action: sha ? 'update' : 'create',
            file_path: path,
            content: isBinary
              ? this.encodeBase64Binary(content)
              : content,
            encoding: isBinary ? 'base64' : 'text',
          }],
        }
      );
      // GitLab doesn't return the new blob SHA - compute it locally so it stays
      // consistent with Tree API blob ids used for change detection
      const contentHash = isBinary
        ? await this.gitBlobSha1Binary(content)
        : await this.gitBlobSha1(content);
      return { sha: contentHash, contentHash };
    }

    const base64Content = isBinary
      ? this.encodeBase64Binary(content)
      : this.encodeBase64Text(content);

    const body: Record<string, string> = {
      message: commitMessage,
      content: base64Content,
      branch: this.config.branch,
    };
    if (sha) body.sha = sha;

    // Retry logic for 409 Conflict errors (concurrent writes)
    const maxRetries = 3;
    for (let attempt = 0; attempt < maxRetries; attempt++) {
      try {
        const method = this.contentsWriteMethod(!sha);
        const data = await this.apiRequest<PutFileResponse>(method,
          this.contentsPath(path), body
        );
        const contentHash = isBinary
          ? await this.gitBlobSha1Binary(content)
          : await this.gitBlobSha1(content as string);
        return { sha: data.content.sha, contentHash };
      } catch (error) {
        const msg = getErrorMessage(error);
        if (msg.includes('409') && attempt < maxRetries - 1) {
          // Wait before retry (exponential backoff: 1s, 2s, 4s)
          const delay = Math.pow(2, attempt) * 1000;
          this.log(`Conflict uploading ${path}, retrying in ${delay}ms...`);
          await new Promise(resolve => window.setTimeout(resolve, delay));
          continue;
        }
        throw error;
      }
    }
    throw new Error(`Failed to upload ${path} after ${maxRetries} attempts`);
  }

  /**
   * LFS upload: object first, pointer second (decision #10 — never commit a
   * pointer without its object). If the content is already a pointer it is
   * committed as-is (decision #9) so pointer text never becomes a new object.
   */
  private async putLfsFile(
    path: string,
    content: string | ArrayBuffer,
    sha?: string
  ): Promise<{ sha: string; contentHash: string }> {
    // Decision #9: content already looks like a pointer → commit it as text
    const asText = content instanceof ArrayBuffer
      ? (content.byteLength <= 1024 ? new TextDecoder().decode(content) : null)
      : content;
    const existingPtr = asText ? parseLfsPointer(asText) : null;
    if (existingPtr) {
      const pointerText = asText as string;
      const result = await this.putTextFile(path, pointerText, sha);
      const contentHash = await this.gitBlobSha1(pointerText);
      return { sha: result.sha, contentHash };
    }

    if (!this.lfsActive) {
      throw new Error(t('file.lfsDisabledReason'));
    }

    let buffer: ArrayBuffer;
    if (content instanceof ArrayBuffer) {
      buffer = content;
    } else {
      // slice() guarantees an exactly-sized ArrayBuffer — TextEncoder's
      // underlying buffer may be larger than the view
      const encoded = new TextEncoder().encode(content);
      buffer = encoded.slice().buffer as ArrayBuffer;
    }

    const size = buffer.byteLength;
    if (size > this.lfsMaxBytes()) {
      throw new Error(t('file.skippedLfsTooLargeReason', {
        max: String(this.config.lfsMaxFileSizeMB ?? 500),
      }));
    }

    const oid = await sha256Hex(buffer);
    const pointerText = formatLfsPointer(oid, size);

    // Object first — if this throws, no pointer is committed
    await this.getLfsClient().upload(oid, size, buffer);

    const result = await this.putTextFile(path, pointerText, sha);
    return { sha: result.sha, contentHash: oid };
  }

  /** Commit a small text blob via the provider's single-file write path. */
  private async putTextFile(
    path: string,
    text: string,
    sha?: string
  ): Promise<{ sha: string }> {
    const now = new Date();
    const dateStr = now.toISOString().replace('T', ' ').substring(0, 19);
    const commitMessage = (this.config.commitMessage || 'sync: {{path}}')
      .replace('{{date}}', dateStr)
      .replace('{{path}}', path);

    if (this.config.provider === 'gitlab') {
      await this.apiRequest('POST',
        `/projects/${this.gitlabProjectId()}/repository/commits`,
        {
          branch: this.config.branch,
          commit_message: commitMessage,
          actions: [{
            action: sha ? 'update' : 'create',
            file_path: path,
            content: text,
            encoding: 'text',
          }],
        }
      );
      return { sha: await this.gitBlobSha1(text) };
    }

    const body: Record<string, string> = {
      message: commitMessage,
      content: this.encodeBase64Text(text),
      branch: this.config.branch,
    };
    if (sha) body.sha = sha;

    const maxRetries = 3;
    for (let attempt = 0; attempt < maxRetries; attempt++) {
      try {
        const method = this.contentsWriteMethod(!sha);
        const data = await this.apiRequest<PutFileResponse>(method,
          this.contentsPath(path), body
        );
        return { sha: data.content.sha };
      } catch (error) {
        const msg = getErrorMessage(error);
        if (msg.includes('409') && attempt < maxRetries - 1) {
          const delay = Math.pow(2, attempt) * 1000;
          await new Promise(resolve => window.setTimeout(resolve, delay));
          continue;
        }
        throw error;
      }
    }
    throw new Error(`Failed to upload ${path} after ${maxRetries} attempts`);
  }

  async deleteFile(path: string, sha: string): Promise<void> {
    if (this.config.provider === 'gitlab') {
      // GitLab: Commits API with a delete action (no CAS needed)
      await this.apiRequest('POST',
        `/projects/${this.gitlabProjectId()}/repository/commits`,
        {
          branch: this.config.branch,
          commit_message: `delete: ${path}`,
          actions: [{ action: 'delete', file_path: path }],
        }
      );
      return;
    }
    await this.apiRequest('DELETE',
      this.contentsPath(path), {
        message: `delete: ${path}`,
        sha,
        branch: this.config.branch,
      }
    );
  }

  async listFiles(path: string = ''): Promise<FileEntry[]> {
    try {
      if (this.config.provider === 'gitlab') {
        // GitLab Tree API (non-recursive): item id is the git object SHA
        const query = `ref=${encodeURIComponent(this.config.branch)}` +
          (path ? `&path=${encodeURIComponent(path)}` : '');
        const data = await this.apiRequest<GitLabTreeItem[]>('GET',
          `/projects/${this.gitlabProjectId()}/repository/tree?${query}`
        );
        if (!Array.isArray(data)) return [];
        return data.map((item) => ({
          name: item.name,
          path: item.path,
          sha: item.id,
          size: 0,
          type: item.type === 'tree' ? 'dir' : 'file',
        }));
      }
      const data = await this.apiRequest<GitHubContentsItem[]>('GET',
        `${this.contentsPath(path)}?ref=${encodeURIComponent(this.config.branch)}`
      );
      if (!Array.isArray(data)) return [];
      return data.map((item) => ({
        name: item.name,
        path: item.path,
        sha: item.sha,
        size: item.size,
        type: item.type,
      }));
    } catch {
      return [];
    }
  }

  async listFilesRecursive(path: string = ''): Promise<FileEntry[]> {
    const entries = await this.listFiles(path);
    const results: FileEntry[] = [];

    for (const entry of entries) {
      if (entry.type === 'file') {
        results.push(entry);
      } else if (entry.type === 'dir') {
        const subEntries = await this.listFilesRecursive(entry.path);
        results.push(...subEntries);
      }
    }
    return results;
  }

  /**
   * Get the current HEAD commit SHA of the configured branch.
   * Returns '' when the branch/repository has no commits yet.
   */
  private async getBranchHeadSha(): Promise<string> {
    if (this.config.provider === 'gitlab') {
      const branchData = await this.apiRequest<{ commit?: { id?: string } }>('GET',
        `/projects/${this.gitlabProjectId()}/repository/branches/${encodeURIComponent(this.config.branch)}`
      );
      return branchData?.commit?.id || '';
    }

    if (this.config.provider === 'gitea' || this.config.provider === 'forgejo' || this.config.provider === 'gitee') {
      const branchData = await this.apiRequest<Record<string, unknown>>('GET',
        `/repos/${this.config.repo}/branches/${this.config.branch}`,
        { silentNotFound: true }
      );
      const commit = branchData?.commit as Record<string, unknown> | undefined;
      // Gitea/Forgejo may use commit.id; GitHub/Gitee use commit.sha
      return (commit?.sha as string) || (commit?.id as string) || '';
    }

    const refData = await this.apiRequest<GitRef | GitRef[]>('GET',
      `/repos/${this.config.repo}/git/refs/heads/${this.config.branch}`
    );
    const branchInfo = Array.isArray(refData) ? refData[0] : refData;
    return branchInfo?.object?.sha || '';
  }

  /**
   * Get remote file tree with SHAs using Git Tree API (single API call)
   * This is much more efficient than fetching each file individually
   */
  async getRemoteTree(): Promise<{ tree: Map<string, string>; headSha: string }> {
    if (this.config.provider === 'gitlab') {
      return this.getGitlabRemoteTree();
    }

    const fileMap = new Map<string, string>();

    try {
      let headSha: string;

      if (this.config.provider === 'gitea' || this.config.provider === 'forgejo' || this.config.provider === 'gitee') {
        // Gitea/Forgejo/Gitee: git/refs endpoint may not work — use branches instead
        const branchData = await this.apiRequest<{ commit?: { sha?: string } }>('GET',
          `/repos/${this.config.repo}/branches/${this.config.branch}`,
          { silentNotFound: true }
        );
        // Gitea/Forgejo may use commit.id; GitHub/Gitee use commit.sha
        headSha = branchData?.commit?.sha || (branchData?.commit as Record<string, unknown>)?.id as string || '';
        if (!headSha) {
          this.logger.warn('Branch API returned no commit SHA — treating as empty repo', {
            repo: this.config.repo,
            branch: this.config.branch,
            response: JSON.stringify(branchData).substring(0, 300),
          });
          return { tree: fileMap, headSha: '' };
        }
      } else {
        // GitHub: use Git Data API
        const refData = await this.apiRequest<GitRef | GitRef[]>('GET',
          `/repos/${this.config.repo}/git/refs/heads/${this.config.branch}`
        );
        const branchInfo = (Array.isArray(refData) ? refData[0] : refData);
        if (!branchInfo?.object?.sha) {
          throw new Error(`Branch not found: ${this.config.branch}`);
        }
        headSha = branchInfo.object.sha;
      }

      // Gitea/Forgejo use ?recursive=true; GitHub uses ?recursive=1
      const recursiveParam = this.config.provider === 'gitea' || this.config.provider === 'forgejo' ? 'recursive=true' : 'recursive=1';
      const tree = await this.apiRequest<GitTreeResponse>('GET',
        `/repos/${this.config.repo}/git/trees/${headSha}?${recursiveParam}`
      );
      if (this.config.provider === 'forgejo' && tree.truncated) {
        throw new Error('Remote tree is truncated; refusing incomplete sync');
      }

      if (tree.tree) {
        for (const item of tree.tree) {
          if (item.type === 'blob') {
            fileMap.set(item.path, item.sha);
          }
        }
      }

      return { tree: fileMap, headSha };
    } catch (error) {
      // 409 is GitHub's "Git Repository is empty". A 404 means the branch or
      // repository could not be found - treating that as an empty remote
      // would let a typo, a renamed branch or a transient error surface as a
      // "remote reset" prompt, so it must fail loudly instead.
      const msg = getErrorMessage(error);
      if (msg.includes('409')) {
        this.logger.warn('Remote tree request failed — treating as empty repo', {
          repo: this.config.repo,
          branch: this.config.branch,
          error: msg,
        });
        return { tree: fileMap, headSha: '' };
      }
      throw error;
    }
  }

  /**
   * GitLab: head SHA from the branch API, file tree from the Tree API.
   * The Tree API is paginated (max 100 items per page) and blob `id`s are
   * git blob SHAs, so they stay consistent with locally computed hashes.
   */
  private async getGitlabRemoteTree(): Promise<{ tree: Map<string, string>; headSha: string }> {
    const fileMap = new Map<string, string>();
    const projectId = this.gitlabProjectId();

    // Head commit SHA. GitLab answers 404 both for an empty repository and
    // for a missing branch, so only the former may be treated as empty.
    let headSha = '';
    try {
      const branchData = await this.apiRequest<{ commit?: { id?: string } }>('GET',
        `/projects/${projectId}/repository/branches/${encodeURIComponent(this.config.branch)}`
      );
      headSha = branchData?.commit?.id || '';
    } catch (error) {
      const msg = getErrorMessage(error);
      if (!msg.includes('404')) throw error;

      const branches = await this.apiRequest<Array<{ name?: string }>>('GET',
        `/projects/${projectId}/repository/branches`
      );
      if (Array.isArray(branches) && branches.length === 0) {
        this.log('Remote tree: empty repository (no branches)');
        return { tree: fileMap, headSha: '' };
      }
      throw new Error(`Branch not found: ${this.config.branch}`);
    }

    const MAX_PAGES = 1000;
    for (let page = 1; page <= MAX_PAGES; page++) {
      const items = await this.apiRequest<GitLabTreeItem[]>('GET',
        `/projects/${projectId}/repository/tree?ref=${encodeURIComponent(this.config.branch)}&recursive=true&per_page=100&page=${page}`
      );
      if (!Array.isArray(items)) break;
      for (const item of items) {
        if (item.type === 'blob') {
          fileMap.set(item.path, item.id);
        }
      }
      if (items.length < 100) break;
    }

    return { tree: fileMap, headSha };
  }

  // ===== History Methods =====

  /**
   * Get commit history
   */
  async getCommitHistory(limit: number = 50): Promise<CommitInfo[]> {
    try {
      if (this.config.provider === 'gitlab') {
        return await this.getGitlabCommits(undefined, limit);
      }
      // Gitea/Forgejo use 'limit'; GitHub uses 'per_page'
      const limitParam = this.config.provider === 'gitea' || this.config.provider === 'forgejo' ? 'limit' : 'per_page';
      const data = await this.apiRequest<Array<Record<string, unknown>>>('GET',
        `/repos/${this.config.repo}/commits?sha=${this.config.branch}&${limitParam}=${limit}`
      );
      return data.map((commit) => {
        const commitData = commit.commit as Record<string, unknown>;
        const author = commitData.author as Record<string, string>;
        return {
          sha: commit.sha as string,
          message: (commitData.message as string).split('\n')[0],
          author: author.name,
          date: author.date,
          files: [],
        };
      });
    } catch (error) {
      console.error('[HybridGitSync] Failed to get commit history:', error);
      return [];
    }
  }

  /**
   * GitLab: commit list for a branch (optionally filtered by file path)
   */
  private async getGitlabCommits(filePath?: string, limit: number = 50): Promise<CommitInfo[]> {
    const query = `ref_name=${encodeURIComponent(this.config.branch)}` +
      (filePath ? `&path=${encodeURIComponent(filePath)}` : '') +
      `&per_page=${limit}`;
    const data = await this.apiRequest<Array<Record<string, unknown>>>('GET',
      `/projects/${this.gitlabProjectId()}/repository/commits?${query}`
    );
    return data.map((commit) => ({
      sha: commit.id as string,
      message: (commit.title as string) || '',
      author: commit.author_name as string,
      date: commit.authored_date as string,
      files: [],
    }));
  }

  /**
   * Get commit details with changed files
   */
  async getCommitDetails(sha: string): Promise<CommitDetail | null> {
    try {
      if (this.config.provider === 'gitlab') {
        return await this.getGitlabCommitDetails(sha);
      }
      const data = await this.apiRequest<Record<string, unknown>>('GET',
        `/repos/${this.config.repo}/${this.config.provider === 'forgejo' ? 'git/' : ''}commits/${sha}`
      );
      const commitData = data.commit as Record<string, unknown>;
      const author = commitData.author as Record<string, string>;
      const files = (data.files as Array<Record<string, unknown>>) || [];
      return {
        sha: data.sha as string,
        message: commitData.message as string,
        author: author.name,
        date: author.date,
        files: files.map((f) => ({
          path: f.filename as string,
          status: f.status as string,
          additions: (f.additions as number) ?? 0,
          deletions: (f.deletions as number) ?? 0,
          previousPath: f.previous_filename as string | undefined,
        })),
      };
    } catch (error) {
      console.error('[HybridGitSync] Failed to get commit details:', error);
      return null;
    }
  }

  /**
   * GitLab: single commit detail with changed files (diffs array)
   */
  private async getGitlabCommitDetails(sha: string): Promise<CommitDetail | null> {
    const data = await this.apiRequest<Record<string, unknown>>('GET',
      `/projects/${this.gitlabProjectId()}/repository/commits/${sha}`
    );
    const diffs = (data.diffs as Array<Record<string, unknown>>) || [];
    return {
      sha: data.id as string,
      message: (data.title as string) || '',
      author: data.author_name as string,
      date: data.authored_date as string,
      files: diffs.map((f) => {
        const renamed = !!f.renamed_file;
        const added = !!f.new_file;
        const deleted = !!f.deleted_file;
        return {
          path: f.new_path as string,
          status: renamed ? 'renamed' : added ? 'added' : deleted ? 'deleted' : 'modified',
          additions: 0,
          deletions: 0,
          previousPath: renamed ? f.old_path as string | undefined : undefined,
        };
      }),
    };
  }

  /**
   * Compare two commits and return rename information.
   * Uses the compare API for GitHub/Gitea, falls back to per-commit details for GitLab.
   */
  async compareCommits(baseSha: string, headSha: string): Promise<Array<{ fromPath: string; toPath: string }>> {
    const renames: Array<{ fromPath: string; toPath: string }> = [];

    try {
      if (this.config.provider === 'gitlab') {
        // GitLab doesn't have a compare API that returns renames directly.
        // Get the list of commits between base and head, then check each for renames.
        const commits = await this.getCommitHistory(100);
        // Filter commits that are after baseSha
        const baseIndex = commits.findIndex(c => c.sha === baseSha);
        const relevantCommits = baseIndex > 0 ? commits.slice(0, baseIndex) : commits;

        for (const commit of relevantCommits) {
          const detail = await this.getCommitDetails(commit.sha);
          if (!detail) continue;
          for (const file of detail.files) {
            if (file.status === 'renamed' && file.previousPath) {
              renames.push({ fromPath: file.previousPath, toPath: file.path });
            }
          }
        }
      } else {
        // GitHub and Gitea support the compare API with previous_filename
        const data = await this.apiRequest<Record<string, unknown>>('GET',
          `/repos/${this.config.repo}/compare/${baseSha}...${headSha}`
        );

        const files = (data.files as Array<Record<string, unknown>>) || [];
        for (const file of files) {
          if (file.status === 'renamed' && file.previous_filename) {
            renames.push({
              fromPath: file.previous_filename as string,
              toPath: file.filename as string,
            });
          }
        }
      }
    } catch (error) {
      console.error('[HybridGitSync] Failed to compare commits:', error);
    }

    return renames;
  }

  /**
   * Paths removed on the remote between two commits, using the provider's
   * compare endpoint.
   *
   * Returns `null` when the range cannot be computed reliably - unsupported
   * provider, API error, or a response that may have been truncated. Callers
   * must treat `null` as "no evidence", never as "nothing was deleted".
   */
  private async getRemovedPaths(baseSha: string, headSha: string): Promise<Set<string> | null> {
    // Only GitHub is used here: its compare endpoint reports `status`, which
    // proves the base commit is an ancestor ("ahead"/"identical") rather
    // than an unrelated lineage ("diverged"). Without that proof the diff
    // must not be used - a reset repo could otherwise look like a set of
    // legitimate deletions. GitLab/Gitea/Gitee have no equivalent guarantee
    // in their compare responses, so they stay on the conservative path.
    if (this.config.provider !== 'github') return null;

    try {
      const data = await this.apiRequest<Record<string, unknown>>('GET',
        `/repos/${this.config.repo}/compare/${baseSha}...${headSha}`
      );
      const status = data?.status;
      if (status !== 'ahead' && status !== 'identical') return null;

      const files = data?.files;
      if (!Array.isArray(files)) return null;
      // GitHub caps the compare diff at 300 files; a full response may be
      // truncated, so it cannot be used as proof.
      if (files.length >= 300) return null;

      const removed = new Set<string>();
      for (const file of files as Array<Record<string, unknown>>) {
        if (file.status === 'removed' && typeof file.filename === 'string') {
          removed.add(file.filename);
        }
      }
      return removed;
    } catch (error) {
      this.log('getRemovedPaths: compare unavailable:', getErrorMessage(error));
      return null;
    }
  }

  /**
   * Build a SyncResult signalling that the remote history is unrelated to the
   * last synced state (repo reset/recreated or vault pointed at a new repo).
   * The caller must not have performed any writes before returning this.
   */
  private remoteResetResult(): SyncResult {
    this.logger.warn('Remote history broken or repo reset - aborting sync to prevent data loss');
    return {
      success: false,
      code: 'remote-reset',
      message: t('sync.reset.detectedMessage', { count: String(this.stateManager.cachedPathCount) }),
      error: new Error('remote-reset'),
    };
  }

  /**
   * Identity of the repository this cache belongs to.
   * Stored in sync state so a cache synced against another repo/branch is
   * recognized as stale instead of being reused silently.
   */
  private buildRepoId(): string {
    return `${this.config.provider}|${this.baseUrl}|${this.config.repo}|${this.config.branch}`;
  }

  /**
   * Get the parent commit SHAs of a commit.
   *
   * - `[]` for a root commit (the API returns an empty parents array)
   * - `null` when the response does not expose parent information, so an
   *   unexpected payload is never mistaken for a root commit
   *
   * GitHub-style commit responses expose `parents`. Forgejo's single-commit
   * route is /git/commits/{sha}; GitLab exposes `parent_ids` instead.
   */
  private async getCommitParents(sha: string): Promise<string[] | null> {
    if (this.config.provider === 'gitlab') {
      const data = await this.apiRequest<Record<string, unknown>>('GET',
        `/projects/${this.gitlabProjectId()}/repository/commits/${sha}`
      );
      const ids = data?.parent_ids;
      if (!Array.isArray(ids)) return null;
      return ids.filter((id): id is string => typeof id === 'string' && id !== '');
    }
    const data = await this.apiRequest<Record<string, unknown>>('GET',
      `/repos/${this.config.repo}/${this.config.provider === 'forgejo' ? 'git/' : ''}commits/${sha}`
    );
    const parents = data?.parents;
    if (!Array.isArray(parents)) return null;
    return (parents as Array<Record<string, unknown>>)
      .map(p => typeof p?.sha === 'string' ? p.sha : '')
      .filter(s => s !== '');
  }

  /**
   * Verify that `cachedHeadSha` is an ancestor of `currentHeadSha` by walking
   * **every** parent link (breadth-first, max 1000 commits).
   *
   * - healthy: cached HEAD is reachable from the current tip, so the files
   *   missing from the remote tree were genuinely deleted remotely - proceed
   * - reset: the whole reachable graph was walked without finding the cached
   *   HEAD (history was rewritten/recreated - ask the user, never propagate
   *   "deletions")
   * - unverifiable: the walk limit was hit, a cycle appeared, or the API
   *   failed (refuse to guess - skip the sync)
   *
   * A first-parent-only walk is NOT sufficient: the desktop Git backend
   * commits locally and then runs `git pull --no-rebase`, which produces a
   * merge commit whose first-parent chain excludes the commits pushed by the
   * API backend. Those commits sit on the second-parent line, and deleting
   * files they affect is exactly the case this guard must not misread as a
   * reset.
   */
  private async checkRemoteHistory(
    cachedHeadSha: string,
    currentHeadSha: string
  ): Promise<'healthy' | 'reset' | 'unverifiable'> {
    const MAX_COMMITS = 1000;
    const visited = new Set<string>();
    const queued = new Set<string>([currentHeadSha]);
    const parentCache = new Map<string, string[]>();
    const queue: string[] = [currentHeadSha];

    while (queue.length > 0) {
      if (visited.size > MAX_COMMITS) {
        this.log('checkRemoteHistory: exceeded', MAX_COMMITS, 'commits');
        return 'unverifiable';
      }

      const sha = queue.shift()!;
      if (sha === cachedHeadSha) {
        this.log('checkRemoteHistory: found cached HEAD after walking', visited.size, 'commit(s)');
        return 'healthy';
      }
      if (visited.has(sha)) continue;
      visited.add(sha);

      let parents: string[] | null = null;
      try {
        const cachedParents = parentCache.get(sha);
        parents = cachedParents ?? await this.getCommitParents(sha);
        if (parents !== null) parentCache.set(sha, parents);
      } catch (error) {
        this.log('checkRemoteHistory: error fetching commit', sha, getErrorMessage(error));
        return 'unverifiable';
      }
      // Missing parent information cannot prove (or disprove) ancestry
      if (parents === null) return 'unverifiable';

      for (const parent of parents) {
        if (queued.has(parent)) continue;
        queued.add(parent);
        queue.push(parent);
      }
    }

    this.log('checkRemoteHistory: reached the root without finding', cachedHeadSha);
    return 'reset';
  }

  /**
   * Get file history
   */
  async getFileHistory(path: string, limit: number = 20): Promise<CommitInfo[]> {
    try {
      if (this.config.provider === 'gitlab') {
        return await this.getGitlabCommits(path, limit);
      }
      // Gitea/Forgejo use 'limit'; GitHub uses 'per_page'
      const limitParam = this.config.provider === 'gitea' || this.config.provider === 'forgejo' ? 'limit' : 'per_page';
      const data = await this.apiRequest<Array<Record<string, unknown>>>('GET',
        `/repos/${this.config.repo}/commits?sha=${encodeURIComponent(this.config.branch)}&path=${encodeURIComponent(path)}&${limitParam}=${limit}`
      );
      return data.map((commit) => {
        const commitData = commit.commit as Record<string, unknown>;
        const author = commitData.author as Record<string, string>;
        return {
          sha: commit.sha as string,
          message: (commitData.message as string).split('\n')[0],
          author: author.name,
          date: author.date,
          files: [],
        };
      });
    } catch (error) {
      console.error('[HybridGitSync] Failed to get file history:', error);
      return [];
    }
  }

  /**
   * Get file content at specific commit
   */
  async getFileAtCommit(path: string, sha: string): Promise<string | null> {
    try {
      if (this.config.provider === 'gitlab') {
        const data = await this.apiRequest<FileContent>('GET',
          `/projects/${this.gitlabProjectId()}/repository/files/${encodeURIComponent(path)}?ref=${encodeURIComponent(sha)}`
        );
        if (data.encoding === 'base64') {
          return this.decodeBase64Text(data.content);
        }
        return data.content;
      }
      const data = await this.apiRequest<FileContent>('GET',
        `${this.contentsPath(path)}?ref=${encodeURIComponent(sha)}`
      );
      if (data.encoding === 'base64') {
        // For binary files, we still return string for history view
        // The history view is read-only and doesn't need perfect binary handling
        return this.decodeBase64Text(data.content);
      }
      return data.content;
    } catch (error) {
      console.error('[HybridGitSync] Failed to get file at commit:', error);
      return null;
    }
  }

  /**
   * Get branches list
   */
  async getBranches(): Promise<string[]> {
    try {
      if (this.config.provider === 'gitlab') {
        const data = await this.apiRequest<Array<Record<string, string>>>('GET',
          `/projects/${this.gitlabProjectId()}/repository/branches`
        );
        return data.map((branch) => branch.name);
      }
      const data = await this.apiRequest<Array<Record<string, string>>>('GET',
        `/repos/${this.config.repo}/branches`
      );
      return data.map((branch) => branch.name);
    } catch (error) {
      console.error('[HybridGitSync] Failed to get branches:', error);
      return [];
    }
  }

  // ===== Private helpers =====

  /**
   * Generate Git-compatible blob SHA-1 for text content
   * Git computes SHA as: SHA1("blob " + content.length + "\0" + content)
   */
  async gitBlobSha1(content: string): Promise<string> {
    const encoder = new TextEncoder();
    const contentBytes = encoder.encode(content);
    const header = encoder.encode(`blob ${contentBytes.length}\0`);

    // Combine header and content
    const combined = new Uint8Array(header.length + contentBytes.length);
    combined.set(header);
    combined.set(contentBytes, header.length);

    const hashBuffer = await crypto.subtle.digest('SHA-1', combined);
    const hashArray = Array.from(new Uint8Array(hashBuffer));
    return hashArray.map(b => b.toString(16).padStart(2, '0')).join('');
  }

  /**
   * Generate Git-compatible blob SHA-1 for binary content (ArrayBuffer)
   * Git computes SHA as: SHA1("blob " + content.length + "\0" + content)
   */
  async gitBlobSha1Binary(content: ArrayBuffer): Promise<string> {
    const encoder = new TextEncoder();
    const contentBytes = new Uint8Array(content);
    const header = encoder.encode(`blob ${contentBytes.length}\0`);

    // Combine header and content
    const combined = new Uint8Array(header.length + contentBytes.length);
    combined.set(header);
    combined.set(contentBytes, header.length);

    const hashBuffer = await crypto.subtle.digest('SHA-1', combined);
    const hashArray = Array.from(new Uint8Array(hashBuffer));
    return hashArray.map(b => b.toString(16).padStart(2, '0')).join('');
  }

  private async listLocalFiles(path: string): Promise<string[]> {
    const results: string[] = [];
    const listing = await this.vault.adapter.list(path);
    this.log('Scanning:', path || '/', '→', listing.files.length, 'files,', listing.folders.length, 'folders');
    this.log('Files:', listing.files);
    this.log('Folders:', listing.folders);

    for (const file of listing.files) {
      if (!this.shouldIgnore(file)) {
        results.push(file);
      }
    }

    for (const dir of listing.folders) {
      if (!this.shouldIgnore(dir)) {
        const subFiles = await this.listLocalFiles(dir);
        results.push(...subFiles);
      }
    }

    return results;
  }

  private shouldIgnore(path: string): boolean {
    return this.gitignore.shouldIgnore(path);
  }

  /**
   * GitLab API project id: the URL-encoded namespace/project path
   * (e.g. "namespace%2Fproject"). Must stay a single URL segment so the
   * slash inside the project path is not treated as a path separator.
   */
  private gitlabProjectId(): string {
    return encodeURIComponent(this.config.repo);
  }

  /** Encode each vault path segment before adding it to a Contents API route. */
  private contentsPath(path: string): string {
    return `/repos/${this.config.repo}/contents/${path.split('/').map(encodeURIComponent).join('/')}`;
  }

  private getDefaultBaseUrl(provider: ApiProvider): string {
    switch (provider) {
      case 'github': return 'https://api.github.com';
      case 'gitlab': return 'https://gitlab.com/api/v4';
      case 'gitea': return 'https://gitea.com/api/v1';
      case 'forgejo': return 'https://codeberg.org/api/v1';
      case 'gitee': return 'https://gitee.com/api/v5';
    }
  }

  private async apiRequest<T = unknown>(
    method: string,
    path: string,
    body?: Record<string, unknown>,
    options?: { raw?: boolean; silentNotFound?: boolean }
  ): Promise<T> {
    const [pathPart, queryPart] = path.split('?');
    // Segments already containing '%' are pre-encoded (e.g. GitLab project ids
    // like "ns%2Fproject" and file paths with Chinese characters) - pass them
    // through as-is to avoid double-encoding.
    const encodedPath = pathPart.split('/').map(segment =>
      segment.includes('%') ? segment : encodeURIComponent(segment)
    ).join('/');
    const url = queryPart
      ? `${this.baseUrl}${encodedPath}?${queryPart}`
      : `${this.baseUrl}${encodedPath}`;

    this.log('apiRequest:', method, url);

    const defaultAccept = options?.raw
      ? (this.config.provider === 'github' ? 'application/vnd.github.v3.raw' : '*/*')
      : 'application/json';

    const headers: Record<string, string> = {
      'Authorization': `token ${this.config.token}`,
      'Content-Type': 'application/json',
      'Accept': defaultAccept,
    };

    if (this.config.provider === 'gitlab' || this.config.provider === 'gitee') {
      headers['Authorization'] = `Bearer ${this.config.token}`;
    }

    try {
      const requestOpts: RequestUrlParam = {
        url,
        method,
        headers,
        body: body ? JSON.stringify(body) : undefined,
        throw: false
      };
      if (method === "GET" || method === "HEAD") {
        delete requestOpts.body;
      }
      const response = await requestUrl(requestOpts);

      this.log('apiRequest response status:', response.status);

      if (response.status >= 400) {
        const errorText = response.text || '';
        // 404/409 that callers expect (e.g. branch ref checks, empty repos) are not errors
        const isExpected = !!options?.silentNotFound && (response.status === 404 || response.status === 409);
        if (!isExpected) {
          console.error('[HybridGitSync] apiRequest error:', response.status, url, errorText);
        }
        // Include method + URL in the error for clarity; avoid dumping raw HTML bodies
        throw new Error(`API error ${response.status}: ${method} ${url}`);
      }

      if (options?.raw) {
        return response.arrayBuffer as T;
      }
      return response.json as T;
    } catch (error) {
      if (!(options?.silentNotFound && error instanceof Error && (error.message.startsWith('API error 404') || error.message.startsWith('API error 409')))) {
        console.error('[HybridGitSync] apiRequest exception:', error);
      }
      throw error;
    }
  }
}
