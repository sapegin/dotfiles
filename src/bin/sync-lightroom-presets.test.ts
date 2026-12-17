import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import {
  cleanLightroomPreset,
  formatCleanup,
  formatMoves,
  listRaccoonPresetFiles,
  moveStrayPresets,
} from './sync-lightroom-presets.ts';

function preset(options: {
  name: string;
  attributes?: readonly string[];
  elements?: readonly string[];
}): string {
  const attributes = (options.attributes ?? [])
    .map((attribute) => `   ${attribute}`)
    .join('\n');
  const attributeBlock = attributes === '' ? '' : `${attributes}\n`;
  const elements = (options.elements ?? []).join('\n');
  const elementBlock = elements === '' ? '' : `${elements}\n`;

  return `<x:xmpmeta xmlns:x="adobe:ns:meta/">
 <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
  <rdf:Description rdf:about=""
    xmlns:crs="http://ns.adobe.com/camera-raw-settings/1.0/"
   crs:PresetType="Normal"
   crs:UUID="ABC"
   crs:SupportsAmount="True"
   crs:Version="19.0.1"
${attributeBlock}   crs:HasSettings="True">
   <crs:Name>
    <rdf:Alt>
     <rdf:li xml:lang="x-default">${options.name}</rdf:li>
    </rdf:Alt>
   </crs:Name>
${elementBlock}  </rdf:Description>
 </rdf:RDF>
</x:xmpmeta>
`;
}

function curve(
  channel: '' | 'Red' | 'Green' | 'Blue',
  points: readonly string[]
): string {
  const name = channel === '' ? 'ToneCurvePV2012' : `ToneCurvePV2012${channel}`;
  const items = points
    .map((point) => `     <rdf:li>${point}</rdf:li>`)
    .join('\n');
  return `   <crs:${name}>
    <rdf:Seq>
${items}
    </rdf:Seq>
   </crs:${name}>`;
}

const SHARED_ATTRIBUTES = [
  'crs:Exposure2012="1.00"',
  'crs:Contrast2012="+5"',
  'crs:Texture="-5"',
  'crs:Clarity2012="-10"',
  'crs:Dehaze="-3"',
  'crs:Vibrance="+3"',
  'crs:WhiteBalance="As Shot"',
  'crs:HueAdjustmentRed="+12"',
  'crs:GrainAmount="15"',
  'crs:ProcessVersion="15.4"',
  'crs:CameraProfile="Adobe Color"',
  'crs:ToneCurveName2012="Custom"',
  'crs:CurveRefineSaturation="100"',
] as const;

const SHARED_CURVES = [
  curve('', ['0, 10', '255, 240']),
  curve('Red', ['0, 0', '128, 140', '255, 255']),
] as const;

describe(formatCleanup, () => {
  test('lists each removed setting under the file name', () => {
    expect(
      formatCleanup('01 Curves- Film 2026.xmp', [
        'ProcessVersion',
        'Glow',
        'ToneCurvePV2012Red',
      ])
    ).toBe(`
01 Curves- Film 2026.xmp:
  ↪ ProcessVersion
  ↪ Glow
  ↪ ToneCurvePV2012Red`);
  });
});

describe(formatMoves, () => {
  test('lists each preset under the destination', () => {
    expect(
      formatMoves(['01 Treatment- film.xmp', '01 Treatment- film bright.xmp'])
    ).toBe(`
Into Raccoon:
  ↪ 01 Treatment- film.xmp
  ↪ 01 Treatment- film bright.xmp`);
  });
});

function groupedPreset(group: string): string {
  return `<x:xmpmeta>
 <rdf:RDF>
  <rdf:Description>
   <crs:Group>
    <rdf:Alt>
     <rdf:li xml:lang="x-default">${group}</rdf:li>
    </rdf:Alt>
   </crs:Group>
  </rdf:Description>
 </rdf:RDF>
</x:xmpmeta>
`;
}

describe(listRaccoonPresetFiles, () => {
  let settings: string;
  let raccoon: string;

  beforeEach(async () => {
    settings = await fs.mkdtemp(path.join(os.tmpdir(), 'lightroom-presets-'));
    raccoon = path.join(settings, 'Raccoon');
    await fs.mkdir(raccoon);
    await fs.mkdir(path.join(settings, 'Archive'));
  });

  afterEach(() => fs.rm(settings, { recursive: true, force: true }));

  test('takes a Raccoon preset left in Settings and leaves other folders', async () => {
    await fs.writeFile(
      path.join(settings, '01 Treatment- film.xmp'),
      groupedPreset('Raccoon')
    );
    await fs.writeFile(
      path.join(settings, 'Vignetting.xmp'),
      '<x:xmpmeta></x:xmpmeta>'
    );
    await fs.writeFile(
      path.join(settings, 'Archive', 'ZZ Valencia.xmp'),
      groupedPreset('Raccoon')
    );
    await fs.writeFile(
      path.join(raccoon, '01 Curves- Film 2026.xmp'),
      groupedPreset('Raccoon')
    );

    const listed = await listRaccoonPresetFiles(settings, raccoon);

    expect(listed.map((entry) => [entry.file, entry.stray])).toStrictEqual([
      ['01 Curves- Film 2026.xmp', false],
      ['01 Treatment- film.xmp', true],
    ]);

    await moveStrayPresets(listed, raccoon);

    await expect(
      fs.access(path.join(raccoon, '01 Treatment- film.xmp'))
    ).resolves.toBeUndefined();
    await expect(
      fs.access(path.join(settings, '01 Treatment- film.xmp'))
    ).rejects.toThrow('ENOENT');
    await expect(
      fs.access(path.join(settings, 'Vignetting.xmp'))
    ).resolves.toBeUndefined();
    await expect(
      fs.access(path.join(settings, 'Archive', 'ZZ Valencia.xmp'))
    ).resolves.toBeUndefined();
  });

  test('rejects a Settings copy of a preset already in Raccoon', async () => {
    const contents = groupedPreset('Raccoon');
    await fs.writeFile(path.join(settings, '01 Treatment- film.xmp'), contents);
    await fs.writeFile(path.join(raccoon, '01 Treatment- film.xmp'), contents);

    await expect(listRaccoonPresetFiles(settings, raccoon)).rejects.toThrow(
      'already in Raccoon'
    );
  });
});

describe(cleanLightroomPreset, () => {
  test('keeps tone sliders and the composite curve, and drops color', () => {
    const cleaned = cleanLightroomPreset(
      preset({
        name: '01 Example',
        attributes: SHARED_ATTRIBUTES,
        elements: SHARED_CURVES,
      })
    );

    expect(cleaned.xmp).toContain('crs:Contrast2012="+5"');
    expect(cleaned.xmp).toContain('crs:Texture="-5"');
    expect(cleaned.xmp).toContain('crs:Clarity2012="-10"');
    expect(cleaned.xmp).toContain('crs:Dehaze="-3"');
    expect(cleaned.xmp).toContain('crs:ToneCurveName2012="Custom"');
    expect(cleaned.xmp).toContain('crs:CurveRefineSaturation="100"');
    expect(cleaned.xmp).toContain('<crs:ToneCurvePV2012>');
    expect(cleaned.xmp).toContain('0, 10');
    expect(cleaned.xmp).toContain('crs:UUID="ABC"');
    expect(cleaned.xmp).toContain('01 Example');
    expect(cleaned.xmp).not.toContain('Exposure2012');
    expect(cleaned.xmp).not.toContain('Vibrance');
    expect(cleaned.xmp).not.toContain('WhiteBalance');
    expect(cleaned.xmp).not.toContain('HueAdjustmentRed');
    expect(cleaned.xmp).not.toContain('GrainAmount');
    expect(cleaned.xmp).not.toContain('ProcessVersion');
    expect(cleaned.xmp).not.toContain('CameraProfile');
    expect(cleaned.xmp).not.toContain('ToneCurvePV2012Red');
    expect(cleaned.xmp).not.toContain('128, 140');
  });

  test('keeps colors and channel curves, and drops tone', () => {
    const cleaned = cleanLightroomPreset(
      preset({
        name: '02 Valencia 1',
        attributes: SHARED_ATTRIBUTES,
        elements: [
          ...SHARED_CURVES,
          `   <crs:Look>
    <rdf:Description crs:Name="Adobe Color">
    </rdf:Description>
   </crs:Look>`,
        ],
      })
    );

    expect(cleaned.xmp).toContain('crs:Vibrance="+3"');
    expect(cleaned.xmp).not.toContain('Texture');
    expect(cleaned.xmp).not.toContain('Clarity2012');
    expect(cleaned.xmp).not.toContain('Dehaze');
    expect(cleaned.xmp).toContain('crs:WhiteBalance="As Shot"');
    expect(cleaned.xmp).toContain('crs:HueAdjustmentRed="+12"');
    expect(cleaned.xmp).toContain('crs:CurveRefineSaturation="100"');
    expect(cleaned.xmp).toContain('<crs:ToneCurvePV2012Red>');
    expect(cleaned.xmp).toContain('128, 140');
    expect(cleaned.xmp).not.toContain('<crs:ToneCurvePV2012>');
    expect(cleaned.xmp).not.toContain('0, 10');
    expect(cleaned.xmp).not.toContain('Exposure2012');
    expect(cleaned.xmp).not.toContain('Contrast2012');
    expect(cleaned.xmp).not.toContain('ToneCurveName2012');
    expect(cleaned.xmp).not.toContain('GrainAmount');
    expect(cleaned.xmp).not.toContain('CameraProfile');
    expect(cleaned.xmp).not.toContain('<crs:Look>');
  });

  test('keeps the camera profile and look only on import presets', () => {
    const profile = [
      'crs:CameraProfile="Camera PROVIA/Standard"',
      'crs:CameraProfileDigest="D389E1CA87D86A2ED5B1B676D760B0D5"',
      'crs:LensProfileEnable="1"',
    ] as const;
    const look = `   <crs:Look>
    <rdf:Description crs:Name="Adobe Color">
    </rdf:Description>
   </crs:Look>`;

    const imported = preset({
      name: '00 Junkyard Negative 800 V',
      attributes: profile,
      elements: [look],
    });
    expect(cleanLightroomPreset(imported).xmp).toBe(imported);

    const fix = cleanLightroomPreset(
      preset({
        name: '03 Fix: Lens correction',
        attributes: profile,
        elements: [look],
      })
    );
    expect(fix.xmp).toContain('crs:LensProfileEnable="1"');
    expect(fix.xmp).not.toContain('CameraProfile');
    expect(fix.xmp).not.toContain('<crs:Look>');
  });

  test('keeps the lens profile only on import presets and the lens correction fix', () => {
    const attributes = [
      'crs:LensProfileEnable="1"',
      'crs:LensProfileSetup="Auto"',
      'crs:ColorNoiseReduction="12"',
    ] as const;

    for (const name of [
      '00 Junkyard Negative 800 V',
      '03 Fix: Lens correction',
    ]) {
      const source = preset({ name, attributes });
      expect(cleanLightroomPreset(source).xmp).toBe(source);
    }

    for (const name of [
      '01 Example',
      '02 Valencia 1',
      '03 Fix: Remove color noise',
    ]) {
      const cleaned = cleanLightroomPreset(preset({ name, attributes }));
      expect(cleaned.xmp).not.toContain('LensProfile');
    }
    expect(
      cleanLightroomPreset(
        preset({ name: '03 Fix: Remove color noise', attributes })
      ).xmp
    ).toContain('crs:ColorNoiseReduction="12"');
  });

  test('keeps only color grading on 03 Tone', () => {
    const cleaned = cleanLightroomPreset(
      preset({
        name: '03 Tone: Brownie',
        attributes: [
          'crs:ProcessVersion="6.7"',
          'crs:Contrast2012="+5"',
          'crs:SplitToningShadowHue="33"',
          'crs:SplitToningShadowSaturation="34"',
          'crs:ColorGradeBlending="100"',
        ],
        elements: SHARED_CURVES,
      })
    );

    expect(cleaned.xmp).toContain('crs:SplitToningShadowHue="33"');
    expect(cleaned.xmp).toContain('crs:SplitToningShadowSaturation="34"');
    expect(cleaned.xmp).toContain('crs:ColorGradeBlending="100"');
    expect(cleaned.xmp).not.toContain('ProcessVersion');
    expect(cleaned.xmp).not.toContain('Contrast2012');
    expect(cleaned.xmp).not.toContain('ToneCurvePV2012');
  });

  test('keeps only the adjustment named by a 04 preset', () => {
    const grain = cleanLightroomPreset(
      preset({
        name: '04 Grain 0',
        attributes: [
          'crs:ProcessVersion="6.7"',
          'crs:GrainAmount="0"',
          'crs:Glow="0"',
        ],
      })
    );
    expect(grain.xmp).toContain('crs:GrainAmount="0"');
    expect(grain.xmp).not.toContain('Glow');
    expect(grain.xmp).not.toContain('ProcessVersion');

    const vignette = cleanLightroomPreset(
      preset({
        name: '04 Vignetting 1',
        attributes: [
          'crs:Glow="0"',
          'crs:PostCropVignetteAmount="-7"',
          'crs:OverrideLookVignette="True"',
        ],
      })
    );
    expect(vignette.xmp).toContain('crs:PostCropVignetteAmount="-7"');
    expect(vignette.xmp).toContain('crs:OverrideLookVignette="True"');
    expect(vignette.xmp).not.toContain('crs:Glow');
  });

  test('rejects a 04 preset whose adjustment is unknown or ambiguous', () => {
    expect(() => cleanLightroomPreset(preset({ name: '04 Mystery' }))).toThrow(
      'No single-adjustment rule for "04 Mystery"'
    );
    expect(() =>
      cleanLightroomPreset(preset({ name: '04 Grain glow' }))
    ).toThrow('matches more than one adjustment');
  });

  test('keeps masks, including curves nested inside them', () => {
    const cleaned = cleanLightroomPreset(
      preset({
        name: '05 Portrait 1: glow skin',
        attributes: ['crs:ProcessVersion="11.0"', 'crs:Glow="0"'],
        elements: [
          `   <crs:MaskGroupBasedCorrections>
    <rdf:Seq>
     <rdf:li>
      <rdf:Description crs:What="Correction" crs:LocalExposure="0">
      <crs:MainCurve>
       <rdf:Seq>
        <rdf:li>0, 0</rdf:li>
        <rdf:li>255, 255</rdf:li>
       </rdf:Seq>
      </crs:MainCurve>
      </rdf:Description>
     </rdf:li>
    </rdf:Seq>
   </crs:MaskGroupBasedCorrections>`,
        ],
      })
    );

    expect(cleaned.xmp).toContain('<crs:MaskGroupBasedCorrections>');
    expect(cleaned.xmp).toContain('<crs:MainCurve>');
    expect(cleaned.xmp).toContain('crs:LocalExposure="0"');
    expect(cleaned.xmp).not.toContain('ProcessVersion');
    expect(cleaned.xmp).not.toContain('crs:Glow');
    expect(cleanLightroomPreset(cleaned.xmp).removed).toStrictEqual([]);
    expect(cleanLightroomPreset(cleaned.xmp).xmp).toBe(cleaned.xmp);
  });

  test('rejects a mask preset with no masks and a preset with no prefix', () => {
    expect(() =>
      cleanLightroomPreset(preset({ name: '05 Portrait 1: empty' }))
    ).toThrow('has no masks');
    expect(() =>
      cleanLightroomPreset(preset({ name: 'Loose preset' }))
    ).toThrow('has no group prefix');
    expect(() => cleanLightroomPreset(preset({ name: '06 Later' }))).toThrow(
      'No cleanup rule for "06 Later"'
    );
  });
});
