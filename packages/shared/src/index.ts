export type Platform = 'android' | 'ios';

export type SourceType = 'local' | 'git';

export type BuildFormat = 'apk' | 'aab';

export type BuildStatus = 'queued' | 'running' | 'success' | 'failed' | 'cancelled';

export type BuildStep = 'prepare' | 'install' | 'compile' | 'sign' | 'collect';

/** Phases fines des logs, calquées sur celles d'EAS Build. */
export const BUILD_PHASES = [
  'waiting',
  'spin-up',
  'prepare-project',
  'read-eas-json',
  'read-package-json',
  'install-dependencies',
  'read-app-config',
  'run-expo-doctor',
  'prebuild',
  'restore-cache',
  'prepare-credentials',
  'configure-android-version',
  'bundle-js',
  'run-gradlew',
  'gradle-build-profile',
  'upload-archive',
  'save-cache',
  'cache-stats',
] as const;

export type BuildPhase = (typeof BUILD_PHASES)[number];

export type LogLevel = 'info' | 'ok' | 'warn' | 'error';

export interface Project {
  id: number;
  name: string;
  source: string;
  sourceType: SourceType;
  defaultBranch: string;
  createdAt: string;
}

export interface Build {
  id: number;
  projectId: number;
  platform: Platform;
  profile: string;
  format: BuildFormat;
  branch: string | null;
  commitSha: string | null;
  keystoreId: number | null;
  cleanCache: boolean;
  status: BuildStatus;
  currentStep: BuildStep | null;
  progress: number;
  artifactPath: string | null;
  artifactSize: number | null;
  logPath: string | null;
  errorSummary: string | null;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
}

export interface Keystore {
  id: number;
  projectId: number | null;
  name: string;
  filePath: string;
  alias: string;
  createdAt: string;
}

export interface LogLine {
  ts: string;
  level: LogLevel;
  line: string;
  phase?: BuildPhase;
}

export interface EnvVar {
  id: number;
  projectId: number;
  profile: string | null;
  name: string;
  maskedValue: string;
}

export type WorkerState = 'ready' | 'busy' | 'down' | 'none';

export interface WorkersStatus {
  android: WorkerState;
  ios: WorkerState;
}

export type WsEvent =
  | { type: 'build.status'; buildId: number; status: BuildStatus; step: BuildStep | null; progress: number }
  | { type: 'build.log'; buildId: number; ts: string; level: LogLevel; line: string; phase?: BuildPhase }
  | { type: 'build.finished'; buildId: number; status: 'success' | 'failed' | 'cancelled' }
  | { type: 'workers.status'; android: WorkerState; ios: WorkerState };

export interface SystemCheckItem {
  id: string;
  label: string;
  state: 'ok' | 'warn' | 'missing';
  value: string | null;
  message: string;
}

export interface SystemCheck {
  ready: boolean;
  items: SystemCheckItem[];
}

export interface EasProfile {
  name: string;
  format: BuildFormat;
  distribution: string | null;
  developmentClient: boolean;
}

export interface ProjectWithLastBuild extends Project {
  lastBuild: Build | null;
}

export interface BuildWithProject extends Build {
  projectName: string;
}

export interface BuildList {
  builds: BuildWithProject[];
  total: number;
}

export interface BranchesResponse {
  branches: string[];
  defaultBranch: string;
}

export type BrandingKind = 'logo' | 'favicon';

export interface Branding {
  logoUrl: string | null;
  faviconUrl: string | null;
}

export interface AuthUser {
  id: string;
  email: string;
}

export interface AuthStatus {
  configured: boolean;
  user: AuthUser | null;
}
