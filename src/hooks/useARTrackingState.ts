import { useEffect, useRef, useState, type MutableRefObject } from 'react';
import type { Aircraft, Coordinates } from '../types';
import {
  computeAROverlays,
  smoothAngleDeg,
  type ARAircraftOverlay,
  type ARViewport,
} from '../utils/arPointing';
import { AircraftPredictor } from '../utils/aircraftPrediction';

/** 約30fps。マーカーがカクつかないよう短い周期で更新する */
const TICK_MS = 33;
/** ロック解除後もUIをこの時間キープ */
const LOCK_RELEASE_HOLD_MS = 700;

/**
 * 平滑化の時定数（ms）。大きいほど滑らかだが、実際の景色より遅れて動く。
 * マーカーはカメラ映像（手ぶれにそのまま追従する）に重なるため、
 * 遅れが大きいと機体から離れて見える。小さめに保つこと。
 */
/** 方位はジャイロとコンパスを融合済みで滑らかなので、追加の平滑化は軽くてよい */
const HEADING_TAU_MS = 60;
const ELEVATION_TAU_MS = 40;
const SCREEN_TAU_MS = 50;
/** 視野外インジケーターの向きは、マーカーより少しゆっくり動かす */
const EDGE_DIR_TAU_MS = 120;
/** GPS 高度は誤差が大きく揺れるので、ゆっくり追従させる */
const OBSERVER_ALT_TAU_MS = 4000;

export type ARDisplayState = {
  /** 画面に出すマーカー（光軸に近い順） */
  overlays: ARAircraftOverlay[];
  /** 視野外の機体（画面端に方向を示す） */
  edgeIndicators: ARAircraftOverlay[];
  /** ロック中の機体（受信した元データ。ポップアップ表示用） */
  locked: Aircraft | null;
  lockUiActive: boolean;
};

type Inputs = {
  location: Coordinates | null;
  /** カメラの方位（度）。高頻度更新のため ref で受け取る */
  headingRef: MutableRefObject<number | null>;
  /** 端末の仰角（度）。高頻度更新のため ref で受け取る */
  elevationRef: MutableRefObject<number | null>;
  aircraft: readonly Aircraft[];
  viewport: ARViewport;
};

const EMPTY_DISPLAY: ARDisplayState = {
  overlays: [],
  edgeIndicators: [],
  locked: null,
  lockUiActive: false,
};

function icaoKey(icao24: string): string {
  return icao24.trim().toLowerCase();
}

/** 経過時間に依存しない指数平滑化の係数 */
function smoothingAlpha(dtMs: number, tauMs: number): number {
  return 1 - Math.exp(-dtMs / tauMs);
}

export function useARTrackingState({
  location,
  headingRef,
  elevationRef,
  aircraft,
  viewport,
}: Inputs): ARDisplayState {
  const inputsRef = useRef({ location, aircraft, viewport });
  inputsRef.current = { location, aircraft, viewport };

  const stickyLockIcaoRef = useRef<string | null>(null);
  const smoothedHeadingRef = useRef<number | null>(null);
  const smoothedElevationRef = useRef<number | null>(null);
  const smoothedObserverAltRef = useRef<number | null>(null);
  const smoothScreenRef = useRef(new Map<string, { x: number; y: number }>());
  const smoothEdgeRef = useRef(new Map<string, { x: number; y: number }>());
  const predictorRef = useRef(new AircraftPredictor());
  const lastTickAtRef = useRef<number | null>(null);

  const displayLockedRef = useRef<Aircraft | null>(null);
  const lockLostAtRef = useRef<number | null>(null);

  const [display, setDisplay] = useState<ARDisplayState>(EMPTY_DISPLAY);

  useEffect(() => {
    const resetTracking = (): void => {
      stickyLockIcaoRef.current = null;
      smoothedHeadingRef.current = null;
      smoothedElevationRef.current = null;
      smoothedObserverAltRef.current = null;
      smoothScreenRef.current = new Map();
      smoothEdgeRef.current = new Map();
      predictorRef.current.reset();
      lastTickAtRef.current = null;
      displayLockedRef.current = null;
      lockLostAtRef.current = null;
    };

    const tick = (): void => {
      const { location: loc, aircraft: list, viewport: vp } = inputsRef.current;
      const hdg = headingRef.current;
      const elev = elevationRef.current;

      if (loc == null || hdg == null || elev == null) {
        resetTracking();
        setDisplay((prev) => (prev === EMPTY_DISPLAY ? prev : EMPTY_DISPLAY));
        return;
      }

      const now = Date.now();
      const dtMs =
        lastTickAtRef.current == null
          ? TICK_MS
          : Math.min(500, Math.max(1, now - lastTickAtRef.current));
      lastTickAtRef.current = now;

      smoothedHeadingRef.current =
        smoothedHeadingRef.current == null
          ? hdg
          : smoothAngleDeg(
              smoothedHeadingRef.current,
              hdg,
              smoothingAlpha(dtMs, HEADING_TAU_MS),
            );

      {
        const prev = smoothedElevationRef.current;
        smoothedElevationRef.current =
          prev == null
            ? elev
            : prev + (elev - prev) * smoothingAlpha(dtMs, ELEVATION_TAU_MS);
      }

      const rawAlt = loc.altitude ?? 0;
      {
        const prev = smoothedObserverAltRef.current;
        smoothedObserverAltRef.current =
          prev == null
            ? rawAlt
            : prev + (rawAlt - prev) * smoothingAlpha(dtMs, OBSERVER_ALT_TAU_MS);
      }

      // 受信データを現在時刻まで進めた位置で計算する
      const originalsByIcao = new Map<string, Aircraft>();
      const predicted: Aircraft[] = [];
      for (const ac of list) {
        const key = icaoKey(ac.icao24);
        if (!key) continue;
        originalsByIcao.set(key, ac);
        predicted.push(
          predictorRef.current.predict(ac, now, dtMs, loc.latitude, loc.longitude),
        );
      }
      predictorRef.current.prune(new Set(originalsByIcao.keys()));

      const result = computeAROverlays(
        predicted,
        smoothedHeadingRef.current,
        smoothedElevationRef.current ?? elev,
        loc.latitude,
        loc.longitude,
        smoothedObserverAltRef.current,
        vp,
        stickyLockIcaoRef.current,
      );

      if (result.locked != null) {
        const lockedKey = icaoKey(result.locked.icao24);
        lockLostAtRef.current = null;
        stickyLockIcaoRef.current = lockedKey;
        displayLockedRef.current = originalsByIcao.get(lockedKey) ?? result.locked;
      } else if (displayLockedRef.current != null) {
        if (lockLostAtRef.current == null) {
          lockLostAtRef.current = now;
        }
        if (now - lockLostAtRef.current >= LOCK_RELEASE_HOLD_MS) {
          displayLockedRef.current = null;
          stickyLockIcaoRef.current = null;
        } else {
          const holdKey = icaoKey(displayLockedRef.current.icao24);
          const fresh = originalsByIcao.get(holdKey);
          if (fresh != null) {
            displayLockedRef.current = fresh;
          }
        }
      } else {
        stickyLockIcaoRef.current = null;
      }

      // 画面位置を軽く平滑化（機体ごと）。視野から外れた機体の状態は捨てる
      const alpha = smoothingAlpha(dtMs, SCREEN_TAU_MS);
      const nextSmooth = new Map<string, { x: number; y: number }>();
      const overlays = result.overlays.map((item) => {
        const key = icaoKey(item.aircraft.icao24);
        const prev = smoothScreenRef.current.get(key);
        const x = prev == null ? item.screenX : prev.x + (item.screenX - prev.x) * alpha;
        const y = prev == null ? item.screenY : prev.y + (item.screenY - prev.y) * alpha;
        nextSmooth.set(key, { x, y });
        return { ...item, screenX: x, screenY: y };
      });
      smoothScreenRef.current = nextSmooth;

      // 視野外インジケーターの向きも軽く平滑化する
      const edgeAlpha = smoothingAlpha(dtMs, EDGE_DIR_TAU_MS);
      const nextEdge = new Map<string, { x: number; y: number }>();
      const edgeIndicators = result.edgeIndicators.map((item) => {
        const key = icaoKey(item.aircraft.icao24);
        const prev = smoothEdgeRef.current.get(key);
        const x = prev == null ? item.dirX : prev.x + (item.dirX - prev.x) * edgeAlpha;
        const y = prev == null ? item.dirY : prev.y + (item.dirY - prev.y) * edgeAlpha;
        nextEdge.set(key, { x, y });
        return { ...item, dirX: x, dirY: y };
      });
      smoothEdgeRef.current = nextEdge;

      const locked = displayLockedRef.current;
      if (overlays.length === 0 && edgeIndicators.length === 0 && locked == null) {
        // 何も出さないときは再描画しない
        setDisplay((prev) => (prev === EMPTY_DISPLAY ? prev : EMPTY_DISPLAY));
        return;
      }
      setDisplay({ overlays, edgeIndicators, locked, lockUiActive: locked != null });
    };

    tick();
    const id = setInterval(tick, TICK_MS);
    return () => {
      clearInterval(id);
      resetTracking();
    };
  }, [headingRef, elevationRef]);

  return display;
}
