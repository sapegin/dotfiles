// Clean Raccoon Lightroom presets, then mirror them into the dotfiles repo.
//
// Presets are read, cleaned, and written back to the source folder; then backed
// up to dotfiles. Quit Lightroom first. An open catalog writes the old presets
// back on quit.
//
// A preset whose group is Raccoon, but which Lightroom saved in the Settings
// folder beside Raccoon, is moved into Raccoon. Presets in other folders,
// including Archive, stay where they are.
//
// The preset name's two-digit prefix decides which settings it may keep. Preset
// identity (name, group, UUID, and the Supports flags) always stays. A camera
// profile and its look stay only on 00. A lens profile stays only on 00 and on
// 03 Fix: Lens correction.
//
// - 00 — unchanged. These are the import presets.
// - 01 — treatments. Base sliders (except exposure), presence (texture, clarity,
//   dehaze), and the composite tone curve. Color is removed, including the
//   red, green, and blue curves.
// - 02 — looks. Color, including the red, green, and blue curves. Tone
//   sliders, the composite tone curve, and presence are removed.
// - 03 Tone — color grading only. 03 Fix keeps that fix. Lens correction is
//   the only 03 preset that keeps a lens profile.
// - 04 — one adjustment, taken from the name: grain, vignetting, or glow.
// - 05 — masks only.
//
// - Clean the presets and back them up:
//
// `sync-lightroom-presets`
//
// - Report what would be removed, and which presets would move into Raccoon.
//   Nothing is written or moved:
//
// `sync-lightroom-presets --dry-run`
//
// ---
// Author: Artem Sapegin, sapegin.me
// License: MIT
// https://github.com/sapegin/dotfiles

import fs from 'node:fs/promises';
import path from 'node:path';
import { isAppProcessRunning } from '../util/apps.ts';
import { parseArgs, type ParsedArgs } from '../util/args.ts';
import { atomicWrite, dirs, doesPathExist, tildify } from '../util/files.ts';
import { mirrorFolder } from '../util/sync.ts';
import { run, UserError } from '../util/tui.ts';

const OPTIONS = [{ name: 'dry-run', type: 'boolean', default: false }] as const;

export type Options = ParsedArgs<typeof OPTIONS>;

const PRESETS_DIR = path.join(
  dirs.pictures,
  'Lightroom/Lightroom Settings/Settings/Raccoon'
);
const SETTINGS_DIR = path.dirname(PRESETS_DIR);
const BACKUP_DIR = path.join(dirs.dotfiles, 'lightroom/presets');
const PRESET_GROUP_NAME = 'Raccoon';

const PRESET_NAME = /<crs:Name>\s*<rdf:Alt>\s*<rdf:li[^>]*>([^<]*)<\/rdf:li>/;
const PRESET_GROUP = /<crs:Group>\s*<rdf:Alt>\s*<rdf:li[^>]*>([^<]*)<\/rdf:li>/;

export interface RaccoonPresetFile {
  file: string;
  path: string;
  stray: boolean;
}

/** Develop settings that identify the preset rather than change the photo. */
const METADATA_ATTRIBUTES = new Set([
  'PresetType',
  'Cluster',
  'UUID',
  'RequiresRGBTables',
  'ShowInPresets',
  'ShowInQuickActions',
  'CameraModelRestriction',
  'Copyright',
  'ContactInfo',
  'Version',
  'CompatibleVersion',
  'HasSettings',
]);

const METADATA_ELEMENTS = new Set([
  'Name',
  'ShortName',
  'SortName',
  'Group',
  'Description',
]);

/** Luminance sliders, presence, and the composite tone curve. No exposure. */
const TONE_ATTRIBUTES = new Set([
  'Contrast2012',
  'Highlights2012',
  'Shadows2012',
  'Whites2012',
  'Blacks2012',
  'Texture',
  'Clarity2012',
  'Dehaze',
  'ParametricShadows',
  'ParametricDarks',
  'ParametricLights',
  'ParametricHighlights',
  'ParametricShadowSplit',
  'ParametricMidtoneSplit',
  'ParametricHighlightSplit',
  'ToneCurveName2012',
  'CurveRefineSaturation',
]);

/** The composite point curve. Channel curves are color, so they are absent. */
const TONE_ELEMENTS = new Set(['ToneCurvePV2012']);

const LOOK_COLOR = new Set(['Vibrance', 'Saturation']);

const LOOK_WHITE_BALANCE = new Set([
  'WhiteBalance',
  'Temperature',
  'Tint',
  'IncrementalTemperature',
  'IncrementalTint',
]);

const LOOK_CALIBRATION = new Set([
  'ShadowTint',
  'RedHue',
  'RedSaturation',
  'GreenHue',
  'GreenSaturation',
  'BlueHue',
  'BlueSaturation',
]);

/** Channel curves and point color. The composite curve is tone, so it is absent. */
const LOOK_ELEMENTS = new Set([
  'ToneCurvePV2012Red',
  'ToneCurvePV2012Green',
  'ToneCurvePV2012Blue',
  'PointColors',
  'ColorVariance',
]);

const ADJUSTMENTS = [
  {
    pattern: /\bgrain\b/i,
    keeps: (name: string) => name.startsWith('Grain'),
  },
  {
    pattern: /\bvignetting\b/i,
    keeps: (name: string) =>
      name.startsWith('PostCropVignette') || name === 'OverrideLookVignette',
  },
  {
    pattern: /\bglow\b/i,
    keeps: (name: string) => name.startsWith('Glow'),
  },
] as const;

type SettingKind = 'attribute' | 'element';

interface AdjustmentRule {
  kind: 'adjustment';
  keeps: (name: string) => boolean;
}

type PresetRule =
  | { kind: 'import' }
  | { kind: 'lens-correction' }
  | { kind: 'passthrough' }
  | { kind: 'tone' }
  | { kind: 'look' }
  | { kind: 'color-grade' }
  | AdjustmentRule
  | { kind: 'masks' };

export interface CleanedPreset {
  name: string;
  xmp: string;
  removed: readonly string[];
}

export function cleanLightroomPreset(xmp: string): CleanedPreset {
  const name = readPresetName(xmp);
  const rule = ruleForPreset(name);
  const cleaned = rewritePreset(xmp, rule);
  if (
    rule.kind === 'masks' &&
    !cleaned.xmp.includes('<crs:MaskGroupBasedCorrections')
  ) {
    throw new UserError(`"${name}" has no masks`);
  }

  return { name, ...cleaned };
}

export async function syncLightroomPresets(options: Options): Promise<void> {
  if (options['dry-run'] === false) {
    assertLightroomQuit();
  }
  if ((await doesPathExist(PRESETS_DIR)) === false) {
    throw new UserError(`Presets folder not found: ${tildify(PRESETS_DIR)}`);
  }

  const presets = await listRaccoonPresetFiles(SETTINGS_DIR, PRESETS_DIR);
  if (presets.length === 0) {
    throw new UserError(`No presets in ${tildify(PRESETS_DIR)}`);
  }

  const cleaned = await Promise.all(
    presets.map(async (preset) => {
      const source = await fs.readFile(preset.path, 'utf8');
      return { file: preset.file, ...cleanLightroomPreset(source) };
    })
  );
  const changed = cleaned.filter((preset) => preset.removed.length > 0);
  const moved = presets
    .filter((preset) => preset.stray)
    .map((preset) => preset.file);

  if (changed.length === 0 && moved.length === 0) {
    console.log('Presets already match the rules.');
  }
  if (moved.length > 0) {
    console.log(formatMoves(moved));
  }
  for (const preset of changed) {
    console.log(formatCleanup(preset.file, preset.removed));
  }
  if (options['dry-run']) {
    return;
  }

  await moveStrayPresets(presets, PRESETS_DIR);
  for (const preset of changed) {
    await atomicWrite(path.join(PRESETS_DIR, preset.file), (tempFile) =>
      fs.writeFile(tempFile, preset.xmp)
    );
  }
  await mirrorFolder(PRESETS_DIR, BACKUP_DIR, ['\\.DS_Store$']);
}

/**
 * Raccoon-folder presets, plus Raccoon-group presets Lightroom left in
 * Settings.
 */
export async function listRaccoonPresetFiles(
  settingsDir: string,
  presetsDir: string
): Promise<RaccoonPresetFile[]> {
  const [folderNames, rootNames] = await Promise.all([
    xmpFileNames(presetsDir),
    xmpFileNames(settingsDir),
  ]);
  const inFolder = new Set(folderNames);
  const stray: RaccoonPresetFile[] = [];

  for (const file of rootNames) {
    const filePath = path.join(settingsDir, file);
    const xmp = await fs.readFile(filePath, 'utf8');
    if (readPresetGroup(xmp) !== PRESET_GROUP_NAME) {
      continue;
    }
    if (inFolder.has(file)) {
      throw new UserError(
        `${file} is already in Raccoon, and Lightroom also saved a copy in Settings`
      );
    }
    stray.push({ file, path: filePath, stray: true });
  }

  return [
    ...folderNames.map((file) => ({
      file,
      path: path.join(presetsDir, file),
      stray: false,
    })),
    ...stray,
  ].toSorted((a, b) => a.file.localeCompare(b.file));
}

export async function moveStrayPresets(
  presets: readonly RaccoonPresetFile[],
  presetsDir: string
): Promise<void> {
  for (const preset of presets) {
    if (preset.stray === false) {
      continue;
    }
    await fs.rename(preset.path, path.join(presetsDir, preset.file));
  }
}

export function formatMoves(files: readonly string[]): string {
  return ['\nInto Raccoon:', ...files.map((file) => `  ↪ ${file}`)].join('\n');
}

export function formatCleanup(
  file: string,
  removed: readonly string[]
): string {
  return [`\n${file}:`, ...removed.map((setting) => `  ↪ ${setting}`)].join(
    '\n'
  );
}

function readPresetName(xmp: string): string {
  const match = PRESET_NAME.exec(xmp);
  const name = match?.[1]?.trim();
  if (name === undefined || name === '') {
    throw new UserError('Preset is missing a name');
  }
  return name;
}

function readPresetGroup(xmp: string): string {
  return PRESET_GROUP.exec(xmp)?.[1]?.trim() ?? '';
}

async function xmpFileNames(directory: string): Promise<string[]> {
  const entries = await fs.readdir(directory, { withFileTypes: true });
  return entries
    .filter((entry) => entry.isFile() && entry.name.endsWith('.xmp'))
    .map((entry) => entry.name)
    .toSorted();
}

function ruleForPreset(name: string): PresetRule {
  const prefix = /^(\d{2})\b/.exec(name);
  if (prefix === null) {
    throw new UserError(`"${name}" has no group prefix`);
  }

  switch (prefix[1]) {
    case '00':
      return { kind: 'import' };
    case '03':
      return ruleForPartial(name);
    case '01':
      return { kind: 'tone' };
    case '02':
      return { kind: 'look' };
    case '04':
      return { kind: 'adjustment', keeps: adjustmentKeeps(name) };
    case '05':
      return { kind: 'masks' };
    default:
      throw new UserError(`No cleanup rule for "${name}"`);
  }
}

function ruleForPartial(name: string): PresetRule {
  const label = name.replace(/^\d{2}\s*/, '');
  if (/\bTone\b/i.test(label)) {
    return { kind: 'color-grade' };
  }
  if (/\bLens correction\b/i.test(label)) {
    return { kind: 'lens-correction' };
  }
  if (/\bFix\b/i.test(label)) {
    return { kind: 'passthrough' };
  }
  throw new UserError(`No cleanup rule for "${name}"`);
}

function adjustmentKeeps(name: string): (setting: string) => boolean {
  const label = name.replace(/^\d{2}\s*/, '');
  const matches = ADJUSTMENTS.filter((adjustment) =>
    adjustment.pattern.test(label)
  );
  if (matches.length !== 1) {
    const message =
      matches.length === 0
        ? `No single-adjustment rule for "${name}"`
        : `"${name}" matches more than one adjustment`;
    throw new UserError(message);
  }
  return matches[0].keeps;
}

/** The Basic-panel profile. Lens profiles are a different group. */
const PROFILE_ATTRIBUTES = new Set(['CameraProfile', 'CameraProfileDigest']);

function isProfileSetting(kind: SettingKind, name: string): boolean {
  return kind === 'attribute' ? PROFILE_ATTRIBUTES.has(name) : name === 'Look';
}

function isMetadataAttribute(name: string): boolean {
  return METADATA_ATTRIBUTES.has(name) || name.startsWith('Supports');
}

function isColorGradeAttribute(name: string): boolean {
  return name.startsWith('SplitToning') || name.startsWith('ColorGrade');
}

function isLookAttribute(name: string): boolean {
  return (
    LOOK_COLOR.has(name) ||
    LOOK_WHITE_BALANCE.has(name) ||
    LOOK_CALIBRATION.has(name) ||
    name === 'CurveRefineSaturation' ||
    isColorGradeAttribute(name) ||
    /^(?:Hue|Saturation|Luminance)Adjustment/.test(name)
  );
}

function keepsSetting(
  rule: PresetRule,
  kind: SettingKind,
  name: string
): boolean {
  if (kind === 'attribute' && isMetadataAttribute(name)) {
    return true;
  }
  if (kind === 'element' && METADATA_ELEMENTS.has(name)) {
    return true;
  }
  if (isProfileSetting(kind, name)) {
    return rule.kind === 'import';
  }
  if (kind === 'attribute' && name.startsWith('LensProfile')) {
    return rule.kind === 'import' || rule.kind === 'lens-correction';
  }

  switch (rule.kind) {
    case 'import':
    case 'lens-correction':
    case 'passthrough':
      return true;
    case 'tone':
      return kind === 'attribute'
        ? TONE_ATTRIBUTES.has(name)
        : TONE_ELEMENTS.has(name);
    case 'look':
      return kind === 'attribute'
        ? isLookAttribute(name)
        : LOOK_ELEMENTS.has(name);
    case 'color-grade':
      return kind === 'attribute' && isColorGradeAttribute(name);
    case 'adjustment':
      return kind === 'attribute' && rule.keeps(name);
    case 'masks':
      return kind === 'element' && name === 'MaskGroupBasedCorrections';
  }
}

function rewritePreset(
  xmp: string,
  rule: PresetRule
): { xmp: string; removed: string[] } {
  const openStart = xmp.indexOf('<rdf:Description');
  if (openStart === -1) {
    throw new UserError('Preset is missing rdf:Description');
  }
  const openEnd = endOfTag(xmp, openStart);
  const closeStart = xmp.lastIndexOf('</rdf:Description>');
  if (closeStart < openEnd) {
    throw new UserError('Preset is missing a closing rdf:Description');
  }

  const attributes = filterAttributes(
    xmp.slice(openStart, openEnd + 1),
    (name) => keepsSetting(rule, 'attribute', name)
  );
  const elements = filterElements(xmp.slice(openEnd + 1, closeStart), (name) =>
    keepsSetting(rule, 'element', name)
  );
  const removed = [...attributes.removed, ...elements.removed];
  if (removed.length === 0) {
    return { xmp, removed };
  }

  return {
    xmp:
      xmp.slice(0, openStart) +
      attributes.text +
      elements.text +
      xmp.slice(closeStart),
    removed,
  };
}

function filterAttributes(
  openTag: string,
  keep: (name: string) => boolean
): { text: string; removed: string[] } {
  const removed: string[] = [];
  const text = openTag.replaceAll(
    /\r?\n[ \t]*crs:([A-Za-z0-9_]+)="[^"]*"/g,
    (match, name: string) => {
      if (keep(name)) {
        return match;
      }
      removed.push(name);
      return '';
    }
  );
  return { text, removed };
}

function filterElements(
  inner: string,
  keep: (name: string) => boolean
): { text: string; removed: string[] } {
  const removed: string[] = [];
  let text = '';
  let index = 0;

  while (index < inner.length) {
    const start = inner.indexOf('<crs:', index);
    if (start === -1) {
      text += inner.slice(index);
      break;
    }

    text += inner.slice(index, start);
    const element = readElement(inner, start);
    if (keep(element.name)) {
      text += inner.slice(start, element.end);
    } else {
      removed.push(element.name);
      text = text.replace(/[ \t]*$/, '');
    }
    index = element.end;
  }

  return { text, removed };
}

function readElement(
  xml: string,
  start: number
): { name: string; end: number } {
  const nameMatch = /^<crs:([A-Za-z0-9_]+)/.exec(xml.slice(start));
  if (nameMatch === null) {
    throw new UserError('Preset has a broken element');
  }

  const name = nameMatch[1];
  const openEnd = endOfTag(xml, start);
  if (xml[openEnd - 1] === '/') {
    return { name, end: openEnd + 1 };
  }

  const close = `</crs:${name}>`;
  let depth = 1;
  let index = openEnd + 1;
  while (depth > 0) {
    const nextClose = xml.indexOf(close, index);
    if (nextClose === -1) {
      throw new UserError(`Preset has an unclosed crs:${name}`);
    }
    const nextOpen = indexOfStartTag(xml, name, index, nextClose);
    if (nextOpen !== -1) {
      depth += 1;
      index = nextOpen + 1;
      continue;
    }
    depth -= 1;
    index = nextClose + close.length;
  }

  return { name, end: index };
}

/** Next `<crs:name` that is this element and not a longer name such as `…Red`. */
function indexOfStartTag(
  xml: string,
  name: string,
  from: number,
  before: number
): number {
  const token = `<crs:${name}`;
  let index = from;
  while (index < before) {
    const found = xml.indexOf(token, index);
    if (found === -1 || found >= before) {
      return -1;
    }
    if (found + token.length >= xml.length) {
      return -1;
    }
    if (/[\s/>]/.test(xml[found + token.length])) {
      return found;
    }
    index = found + token.length;
  }
  return -1;
}

function endOfTag(xml: string, start: number): number {
  let quoted = false;
  for (let index = start; index < xml.length; index++) {
    const character = xml[index];
    if (character === '"') {
      quoted = !quoted;
    } else if (character === '>' && quoted === false) {
      return index;
    }
  }
  throw new UserError('Preset has an unclosed tag');
}

function assertLightroomQuit(): void {
  if (isAppProcessRunning('Adobe Lightroom Classic') === false) {
    return;
  }
  throw new UserError(
    'Quit Lightroom Classic first. An open catalog writes the old presets back on quit.'
  );
}

await run(import.meta.url, () => syncLightroomPresets(parseArgs(OPTIONS)));
