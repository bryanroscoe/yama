// One-time back alignment override in ExportDialog ("Backs only"): either drop a flatbed scan of
// a crooked printed front sheet (200 dpi PNG/JPEG recommended) so Yama measures the Silhouette
// registration marks and calculates compensating one-off back settings, or enter one-off numbers
// directly. Never modifies the project's saved settings, profile or calibration log.
import {
  expectedFrontMarks,
  FRONT_SCAN_MISFIT,
  FRONT_SCAN_SCALE_WARN,
  RECOMMENDED_SCAN_DPI,
  type BackFit,
  type CornerId,
  type FrontScanBaseline,
  type FrontScanResult,
  type PrintSettings,
} from "@yama/core/print";
import { useEffect, useId, useRef, useState } from "react";
import { ActionBar, Button, Details, Field, StatusPill } from "../components/ui";
import {
  clearFrontBaseline,
  drawScanOverlay,
  frontBaselineKey,
  loadFrontBaseline,
  loadFrontScanFile,
  loadScanCorner,
  runFrontScanAnalysis,
  saveFrontBaseline,
  saveScanCorner,
  type LoadedFrontScan,
} from "./frontScanBrowser";

const signed = (v: number, digits: number) => `${v > 0 ? "+" : v < 0 ? "−" : ""}${Math.abs(v).toFixed(digits)}`;
const mm = (v: number) => `${Math.abs(v).toFixed(2)} mm`;
const today = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};

const DPI_SOURCE_WORDS: Record<FrontScanResult["dpiSource"], string> = {
  "png-phys": "from PNG header",
  "jpeg-exif": "from EXIF",
  "jpeg-jfif": "from JPEG header",
  manual: "manual",
  "paper-size": "matched to paper size",
  "flatbed-width": "matched to flatbed width",
};

const CORNER_WORDS: Record<CornerId, string> = { tl: "Top left", tr: "Top right", bl: "Bottom left", br: "Bottom right" };

/** The baseline was measured from another corner (or none), so subtracting it would leave the difference in. */
const baselineCornerDiffers = (result: FrontScanResult, baseline: FrontScanBaseline | null, corner: CornerId | null) => result.looseOrigin && !!baseline && (baseline.corner ?? null) !== corner;

function OneTimeNum({
  label,
  value,
  onChange,
  min,
  max,
  step,
  unit,
  disabled,
}: {
  label: string;
  value: number;
  onChange: (v: number) => void;
  min: number;
  max: number;
  step: number;
  unit: string;
  disabled?: boolean;
}) {
  const [text, setText] = useState<string | null>(null);
  // Sync displayed text if `value` changes externally (e.g. a scan dropped or Clear pressed while focused).
  useEffect(() => {
    setText((cur) => (cur !== null && Number(cur) !== value ? null : cur));
  }, [value]);
  return (
    <Field label={`${label} (${unit})`} className="pp-num">
      <input
        type="number"
        inputMode={min < 0 ? undefined : "decimal"}
        min={min}
        max={max}
        step={step}
        disabled={disabled}
        value={text ?? String(Math.round(value * 1000) / 1000)}
        onChange={(e) => {
          setText(e.target.value);
          const v = Number(e.target.value);
          if (e.target.value.trim() !== "" && Number.isFinite(v)) onChange(Math.min(max, Math.max(min, v)));
        }}
        onBlur={() => setText(null)}
      />
    </Field>
  );
}

export function FrontScanPanel({
  settings: s,
  profileId,
  override,
  onChange,
  selectedSheets,
  disabled = false,
}: {
  settings: PrintSettings;
  profileId: string | null;
  override: BackFit | null;
  onChange: (next: BackFit | null) => void;
  selectedSheets: number;
  disabled?: boolean;
}) {
  const inputId = useId();
  const expected = expectedFrontMarks(s);
  const baseKey = frontBaselineKey(s, profileId);
  const [baseline, setBaseline] = useState<FrontScanBaseline | null>(() => loadFrontBaseline(s, profileId));
  const [loaded, setLoaded] = useState<LoadedFrontScan | null>(null);
  const [manualDpiText, setManualDpiText] = useState("");
  const [showDpiInput, setShowDpiInput] = useState(false);
  const [flip180, setFlip180] = useState(false);
  const [corner, setCorner] = useState<CornerId | null>(loadScanCorner);
  const [scanning, setScanning] = useState(false);
  const [scanError, setScanError] = useState<string | null>(null);
  const [result, setResult] = useState<FrontScanResult | null>(null);
  const [dragging, setDragging] = useState(false);
  const [baselineSavedNote, setBaselineSavedNote] = useState<string | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const loadedRef = useRef<LoadedFrontScan | null>(null);
  const loadToken = useRef(0);

  const releaseScan = (scan: LoadedFrontScan | null) => {
    if (!scan) return;
    scan.previewCanvas.width = 0;
    scan.previewCanvas.height = 0;
  };

  // Invalidate any in-flight scan decode and release canvas memory on unmount.
  useEffect(() => {
    loadedRef.current = loaded;
  }, [loaded]);
  useEffect(() => {
    return () => {
      loadToken.current++;
      releaseScan(loadedRef.current);
      loadedRef.current = null;
    };
  }, []);

  const baselineRef = useRef(baseline);
  useEffect(() => {
    baselineRef.current = baseline;
  }, [baseline]);

  // Reload saved baseline if the layout or profile changes (the profiles may load after the scan),
  // and read the scan against it, so the adjustment never comes from the baseline before.
  useEffect(() => {
    const saved = loadFrontBaseline(s, profileId);
    setBaseline(saved);
    baselineRef.current = saved;
    if (loadedRef.current) analyze(loadedRef.current, { dpiText: manualDpiText, base: saved, flip: flip180, applyResult: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [baseKey]);

  const effective: BackFit = override ?? { backRotate: s.backRotate, backOffsetX: s.backOffsetX, backOffsetY: s.backOffsetY };
  const isActive =
    override !== null &&
    (override.backRotate !== s.backRotate || override.backOffsetX !== s.backOffsetX || override.backOffsetY !== s.backOffsetY);

  // Draw the verification overlay whenever a scan succeeds.
  useEffect(() => {
    if (canvasRef.current && loaded && result) drawScanOverlay(canvasRef.current, loaded, result);
  }, [loaded, result]);

  const analyze = (
    scan: LoadedFrontScan,
    opts: { dpiText: string; base: FrontScanBaseline | null; flip: boolean; applyResult: boolean; corner?: CornerId | null },
  ) => {
    const from = opts.corner !== undefined ? opts.corner : corner;
    const parsedDpi = opts.dpiText.trim() ? Number(opts.dpiText.trim()) : null;
    const manualDpi = parsedDpi && Number.isFinite(parsedDpi) && parsedDpi >= 50 && parsedDpi <= 4800 ? parsedDpi : null;
    const res = runFrontScanAnalysis(scan, s, { manualDpi, baseline: opts.base, flip180: opts.flip, corner: from });
    if (typeof res === "string") {
      setResult(null);
      setScanError(res);
      if (opts.applyResult) onChange(null);
      if (/DPI/i.test(res)) setShowDpiInput(true);
      return;
    }
    setScanError(null);
    setResult(res);
    if (opts.applyResult) onChange(res.originUncertain || baselineCornerDiffers(res, opts.base, from) ? null : res.next);
  };

  const handleFile = async (file: File | null | undefined) => {
    if (!file || disabled) return;
    const token = ++loadToken.current;
    // Clear any previous scan's one-time override immediately so a failed replacement never prints stale values.
    onChange(null);
    setResult(null);
    setScanning(true);
    setScanError(null);
    setBaselineSavedNote(null);
    setFlip180(false);
    try {
      const next = await loadFrontScanFile(file);
      if (loadToken.current !== token) {
        releaseScan(next);
        return;
      }
      releaseScan(loadedRef.current);
      loadedRef.current = next;
      setLoaded(next);
      analyze(next, { dpiText: manualDpiText, base: baselineRef.current, flip: false, applyResult: true });
    } catch (e) {
      if (loadToken.current !== token) return;
      releaseScan(loadedRef.current);
      loadedRef.current = null;
      setLoaded(null);
      setResult(null);
      onChange(null);
      setScanError(e instanceof Error ? e.message : "Couldn't read that scan.");
    } finally {
      if (loadToken.current === token) setScanning(false);
    }
  };

  const updateField = (key: keyof BackFit, val: number) => {
    const next: BackFit = { ...effective, [key]: val };
    if (next.backRotate === s.backRotate && next.backOffsetX === s.backOffsetX && next.backOffsetY === s.backOffsetY) {
      onChange(null);
    } else {
      onChange(next);
    }
  };

  const clearAll = () => {
    onChange(null);
    setResult(null);
    setScanError(null);
    setBaselineSavedNote(null);
    releaseScan(loadedRef.current);
    loadedRef.current = null;
    setLoaded(null);
  };

  const saveBaselineFromResult = () => {
    if (!result) return;
    const nextBase: FrontScanBaseline = {
      turn: result.frontPose.turn,
      x: result.frontPose.x,
      y: result.frontPose.y,
      date: today(),
      dpi: Math.round(result.dpi),
      rot90: result.rot90,
      ...(corner ? { corner } : {}),
    };
    saveFrontBaseline(s, profileId, nextBase);
    setBaseline(nextBase);
    // This sheet IS the normal baseline, so reset one-time override and re-evaluate cleanly.
    onChange(null);
    setBaselineSavedNote("Saved as your straight-front baseline. Drop a crooked front scan next to measure the difference.");
    if (loadedRef.current) analyze(loadedRef.current, { dpiText: manualDpiText, base: nextBase, flip: flip180, applyResult: false });
  };

  const removeBaseline = () => {
    clearFrontBaseline(s, profileId);
    setBaseline(null);
    setBaselineSavedNote(null);
    if (loadedRef.current) analyze(loadedRef.current, { dpiText: manualDpiText, base: null, flip: flip180, applyResult: true });
  };

  const scaleOff = result ? Math.abs(result.scale - 1) > FRONT_SCAN_SCALE_WARN : false;
  const baselineRotated = !!(result && result.usedBaseline && baseline?.rot90 !== undefined && baseline.rot90 !== result.rot90);

  const cornerDiffers = !!result && baselineCornerDiffers(result, baseline, corner);

  return (
    <Details
      label={isActive ? "One-time back adjustment (active)" : "One-time back adjustment (crooked front)"}
      open={isActive}
    >
      <div className="pp-front-scan">
        <p className="small dim">
          Adjust <b>this print only</b> without changing your saved layout, profile or calibration log.
        </p>

        {expected ? (
          <>
            <p className="small dim">
              Printed a front slightly crooked? Push it face-down flush into your scanner's corner, scan as <b>PNG or JPEG at {RECOMMENDED_SCAN_DPI} dpi</b> (fastest — 300 dpi
              works too) at your paper size, and drop it here.
            </p>
            <label
              htmlFor={inputId}
              className={`pp-scan-drop${dragging ? " is-over" : ""}${disabled ? " is-disabled" : ""}`}
              onDragOver={(e) => {
                e.preventDefault();
                if (!disabled) setDragging(true);
              }}
              onDragLeave={(e) => {
                if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragging(false);
              }}
              onDrop={(e) => {
                e.preventDefault();
                setDragging(false);
                void handleFile(e.dataTransfer.files?.[0]);
              }}
            >
              <input
                id={inputId}
                type="file"
                accept="image/png,image/jpeg,image/webp"
                disabled={disabled || scanning}
                className="visually-hidden"
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  e.target.value = "";
                  void handleFile(file);
                }}
              />
              <span>
                {scanning
                  ? "Reading registration marks…"
                  : loaded
                    ? `Drop another scan or click to replace (${loaded.fileName})`
                    : `Drop front scan (PNG/JPEG, ${RECOMMENDED_SCAN_DPI} dpi) or click to choose`}
              </span>
            </label>

            <div className="pp-scan-base-row">
              {baseline ? (
                <span className="small dim">
                  Using saved straight-front baseline ({baseline.date}).{" "}
                  <Button size="small" variant="quiet" disabled={disabled} onClick={removeBaseline}>
                    Clear baseline
                  </Button>
                </span>
              ) : (
                <span className="small dim">
                  No straight-front baseline saved yet (measuring against nominal paper edges). Scan one straight front once and save it as a baseline to cancel scanner glass
                  margin and normal front drift.
                </span>
              )}
            </div>

            <Field label="Paper corner in the scan file">
              <select
                value={corner ?? ""}
                disabled={disabled || scanning}
                onChange={(e) => {
                  const next = (e.target.value || null) as CornerId | null;
                  setCorner(next);
                  saveScanCorner(next);
                  if (loaded) analyze(loaded, { dpiText: manualDpiText, base: baseline, flip: flip180, applyResult: true, corner: next });
                }}
              >
                <option value="">Not set</option>
                {(Object.keys(CORNER_WORDS) as CornerId[]).map((c) => (
                  <option key={c} value={c}>
                    {CORNER_WORDS[c]}
                  </option>
                ))}
              </select>
            </Field>

            {showDpiInput && (
              <div className="pp-scan-dpi-row">
                <Field label="Scan DPI (override)" className="pp-num">
                  <input
                    type="number"
                    inputMode="numeric"
                    min={50}
                    max={4800}
                    step={50}
                    placeholder={String(RECOMMENDED_SCAN_DPI)}
                    disabled={disabled}
                    value={manualDpiText}
                    onChange={(e) => {
                      const val = e.target.value;
                      setManualDpiText(val);
                      if (loaded) analyze(loaded, { dpiText: val, base: baseline, flip: flip180, applyResult: true });
                    }}
                  />
                </Field>
                <ActionBar>
                  {[150, 200, 300].map((d) => (
                    <Button
                      key={d}
                      size="small"
                      variant="quiet"
                      disabled={disabled}
                      onClick={() => {
                        const val = String(d);
                        setManualDpiText(val);
                        if (loaded) analyze(loaded, { dpiText: val, base: baseline, flip: flip180, applyResult: true });
                      }}
                    >
                      {d} dpi
                    </Button>
                  ))}
                </ActionBar>
              </div>
            )}

            {scanError && (
              <p className="small pp-layout-warn">
                <StatusPill tone="warn">Check</StatusPill> {scanError}
              </p>
            )}

            {baselineSavedNote && (
              <p className="small">
                <StatusPill tone="good">Saved</StatusPill> {baselineSavedNote}
              </p>
            )}

            {result && (
              <div className="pp-gauge-result">
                <div className="pp-scan-preview-wrap">
                  <canvas ref={canvasRef} className="pp-scan-preview" aria-label="Scanned front with detected registration marks" />
                  <div className="pp-scan-summary">
                    <p className="small">
                      Locked onto <strong>{result.marks.length} marks</strong> at{" "}
                      <strong>{Math.round(result.dpi)} dpi</strong> ({DPI_SOURCE_WORDS[result.dpiSource]}, fit within {mm(result.spread)}).{" "}
                      {!showDpiInput && (
                        <Button size="small" variant="quiet" disabled={disabled} onClick={() => setShowDpiInput(true)}>
                          Change DPI
                        </Button>
                      )}
                    </p>
                    <p className="small">
                      Front landed{" "}
                      <strong>
                        {Math.abs(result.delta.turn) < 0.005 ? "0.00°" : `${Math.abs(result.delta.turn).toFixed(2)}° ${result.delta.turn > 0 ? "clockwise" : "anticlockwise"}`}
                      </strong>
                      ,{" "}
                      <strong>
                        {mm(result.delta.x)} {result.delta.x < 0 ? "left" : "right"}
                      </strong>
                      ,{" "}
                      <strong>
                        {mm(result.delta.y)} {result.delta.y < 0 ? "up" : "down"}
                      </strong>{" "}
                      ({result.usedBaseline ? "vs baseline" : "vs paper edges"}).
                    </p>
                    {result.oversizedScan && (
                      <p className="small dim">Full-bed scan detected — anchored to the flush corner (cyan dashed box).</p>
                    )}
                  </div>
                </div>

                {result.originUncertain && (
                  <p className="small pp-layout-warn">
                    <StatusPill tone="warn">Not applied</StatusPill> The scan isn't quite the paper's size. Choose the corner the sheet was pushed into, as the scan file opens
                    {result.rot90 ? " (the preview above is turned)" : ""}.
                  </p>
                )}
                {cornerDiffers && !result.originUncertain && (
                  <p className="small pp-layout-warn">
                    <StatusPill tone="warn">Not applied</StatusPill> The straight-front baseline was saved with {baseline?.corner ? "another" : "no"} corner chosen. Save it again from a
                    straight front.
                  </p>
                )}
                {result.spread > FRONT_SCAN_MISFIT && (
                  <p className="small pp-layout-warn">
                    <StatusPill tone="warn">Check</StatusPill> Marks miss a rigid rectangle by {mm(result.spread)} on average — check the green crosshairs above and make sure
                    the paper lay flat on the glass.
                  </p>
                )}
                {scaleOff && (
                  <p className="small pp-layout-warn">
                    <StatusPill tone="warn">Check</StatusPill> Marks measure {(result.scale * 100).toFixed(1)}% of expected size — check that the front printed at 100% (not Fit
                    to Page) and the scan DPI is right.
                  </p>
                )}
                {baselineRotated && (
                  <p className="small pp-layout-warn">
                    <StatusPill tone="warn">Check</StatusPill> This scan is rotated differently on the scanner glass from your saved baseline — place it facing the same
                    corner/direction as the baseline so the scanner's glass margin cancels out.
                  </p>
                )}
                {result.clamped && (
                  <p className="small pp-layout-warn">
                    <StatusPill tone="warn">Check</StatusPill> The needed adjustment exceeds Yama's ±3° or ±50 mm limit, so it was held at the limit.
                  </p>
                )}

                <ActionBar>
                  <Button size="small" variant="outline" disabled={disabled || result.originUncertain} onClick={saveBaselineFromResult}>
                    Save as straight-front baseline
                  </Button>
                  {expected.mode === 4 && (
                    <Button
                      size="small"
                      variant="quiet"
                      disabled={disabled}
                      onClick={() => {
                        const nextFlip = !flip180;
                        setFlip180(nextFlip);
                        if (loaded) analyze(loaded, { dpiText: manualDpiText, base: baseline, flip: nextFlip, applyResult: true });
                      }}
                    >
                      Flip scan 180°
                    </Button>
                  )}
                </ActionBar>
              </div>
            )}
          </>
        ) : (
          <p className="small dim">Turn on Silhouette registration marks (Cutter tab) to measure crooked fronts from a flatbed scan, or type one-time back numbers below.</p>
        )}

        <div className="pp-pair">
          <OneTimeNum label="Backs right" value={effective.backOffsetX} onChange={(v) => updateField("backOffsetX", v)} min={-50} max={50} step={0.1} unit="mm" disabled={disabled} />
          <OneTimeNum label="Backs down" value={effective.backOffsetY} onChange={(v) => updateField("backOffsetY", v)} min={-50} max={50} step={0.1} unit="mm" disabled={disabled} />
        </div>
        <OneTimeNum label="Turn the backs (clockwise)" value={effective.backRotate} onChange={(v) => updateField("backRotate", v)} min={-3} max={3} step={0.05} unit="°" disabled={disabled} />

        {isActive && (
          <>
            <p className="small">
              This print only: Turn {signed(s.backRotate, 2)}° → <strong>{signed(effective.backRotate, 2)}°</strong>, Right {signed(s.backOffsetX, 1)} →{" "}
              <strong>{signed(effective.backOffsetX, 1)} mm</strong>, Down {signed(s.backOffsetY, 1)} → <strong>{signed(effective.backOffsetY, 1)} mm</strong>.
            </p>
            {selectedSheets > 1 && (
              <p className="small pp-layout-warn">
                <StatusPill tone="warn">Check</StatusPill> Applies to all {selectedSheets} selected sheets — enter a single sheet number above if only one printed crooked.
              </p>
            )}
            <ActionBar>
              <Button size="small" variant="quiet" disabled={disabled} onClick={clearAll}>
                Clear one-time adjustment
              </Button>
            </ActionBar>
          </>
        )}
      </div>
    </Details>
  );
}
