import type { Aircraft } from '../types';
import { bearingDeg } from './geo';

const EARTH_RADIUS_M = 6_371_000;
/** 標準大気での屈折を含めた見かけの地球半径係数 */
const REFRACTION_RADIUS_FACTOR = 7 / 6;

/**
 * 縦持ち時の背面カメラの「長辺方向」（画面の縦）の視野角（度）。
 * 多くのスマホの標準広角は 60〜70° 前後。機種差があるため、ずれる場合はここで調整する。
 */
export const AR_CAMERA_LONG_FOV_DEG = 66;
/** カメラセンサーの縦持ち時の 幅 / 高さ（4:3） */
const SENSOR_ASPECT_W_OVER_H = 3 / 4;

/** 照準ロック開始（この角度以内） */
export const AR_LOCK_ENTER_THRESHOLD = 10;
/** 照準ロック解除（開始より広くしてチラつき防止） */
export const AR_LOCK_EXIT_THRESHOLD = 16;
/** ロック切替時、新候補が現ロックよりこの角度以上近くないと切替えない */
export const AR_LOCK_HYSTERESIS_DEG = 5;
/** 一度ロックした機体を、視野外まで保持する視野倍率 */
export const AR_STICKY_FOV_SCALE = 1.22;
/** マーカーを表示する視野倍率（端でチラつかないよう少し余裕を持たせる） */
export const AR_VISIBLE_FOV_SCALE = 1.08;
/** 画面上に同時に出すマーカー数 */
export const AR_MAX_VISIBLE_MARKERS = 8;
/** 視野外の機体を示す画面端インジケーターの数（近い順） */
export const AR_MAX_EDGE_INDICATORS = 4;

/** 画面（プレビュー）の見え方。幅・高さから実際のカメラ視野に合わせて求める */
export type ARViewport = {
  /** 画面左右端までの tan(水平半視野角) */
  tanHalfH: number;
  /** 画面上下端までの tan(垂直半視野角) */
  tanHalfV: number;
};

function toRad(deg: number): number {
  return (deg * Math.PI) / 180;
}

function toDeg(rad: number): number {
  return (rad * 180) / Math.PI;
}

/**
 * プレビュー表示サイズからカメラの射影パラメータを求める。
 * 画面は縦横とも同じ「度/ピクセル」になるよう、カメラの画角から導出する
 * （縦と横で別々の画角を固定すると、上下左右で動く速さが食い違ってしまう）。
 */
export function createARViewport(
  width: number,
  height: number,
  longFovDeg: number = AR_CAMERA_LONG_FOV_DEG,
): ARViewport {
  const w = width > 0 ? width : 9;
  const h = height > 0 ? height : 16;
  const tanLongHalf = Math.tan(toRad(longFovDeg / 2));
  const viewAspect = w / h;

  if (viewAspect <= SENSOR_ASPECT_W_OVER_H) {
    // 高さに合わせて拡大 → 左右がトリミングされる
    return {
      tanHalfV: tanLongHalf,
      tanHalfH: tanLongHalf * viewAspect,
    };
  }
  // 幅に合わせて拡大 → 上下がトリミングされる
  const tanHalfH = tanLongHalf * SENSOR_ASPECT_W_OVER_H;
  return { tanHalfH, tanHalfV: tanHalfH / viewAspect };
}

export const DEFAULT_AR_VIEWPORT: ARViewport = createARViewport(9, 16);

export function aircraftElevationDeg(
  horizontalDistM: number,
  aircraftAltM: number,
  observerAltM = 0,
): number {
  if (horizontalDistM < 1) return 90;
  // 地球の丸みによる見かけの高度低下（遠方ほど効く）
  const curvatureDropM =
    (horizontalDistM * horizontalDistM) /
    (2 * EARTH_RADIUS_M * REFRACTION_RADIUS_FACTOR);
  const delta = aircraftAltM - observerAltM - curvatureDropM;
  return toDeg(Math.atan2(delta, horizontalDistM));
}

export type ARAircraftOverlay = {
  aircraft: Aircraft;
  /** 画面横方向のずれ角（度、右が正） */
  relativeBearingDeg: number;
  /** 画面縦方向のずれ角（度、上が正） */
  relativeElevationDeg: number;
  /** カメラ光軸との実際の角度差（度） */
  angularDistance: number;
  /** 画面左右端を ±1 とした位置 */
  ndcX: number;
  /** 画面上下端を ±1 とした位置（上が正） */
  ndcY: number;
  /** 画面の左上を (0, 0) とした位置（0〜1、画面外は範囲外の値） */
  screenX: number;
  screenY: number;
  /** カメラの前方にいるか（false ならカメラの背後） */
  inFront: boolean;
  /**
   * 機体がいる方向（画面中心から見た向き。右が +X、上が +Y）。
   * 視野外の機体を画面端のインジケーターで示すのに使う
   */
  dirX: number;
  dirY: number;
};

function icaoKey(icao24: string): string {
  return icao24.trim().toLowerCase();
}

function inFov(overlay: ARAircraftOverlay, scale = 1): boolean {
  return (
    overlay.inFront &&
    Math.abs(overlay.ndcX) <= scale &&
    Math.abs(overlay.ndcY) <= scale
  );
}

/**
 * 機体の方位・仰角とカメラの向きから、画面上の位置を求める。
 * 方位と仰角を単純に引き算せず、3D の向きベクトルで射影するため、
 * 上を向いたときの横方向の縮みも正しく扱える。
 */
function buildOverlay(
  ac: Aircraft,
  deviceHeading: number,
  deviceElevation: number,
  observerLat: number,
  observerLon: number,
  observerAlt: number,
  viewport: ARViewport,
): ARAircraftOverlay | null {
  if (ac.onGround) return null;

  const brg = bearingDeg(observerLat, observerLon, ac.latitude, ac.longitude);
  const horizM = ac.distanceKm * 1000;
  const el = aircraftElevationDeg(horizM, ac.altitudeMeters, observerAlt);

  const az = toRad(brg);
  const e = toRad(el);
  const hdg = toRad(deviceHeading);
  const pitch = toRad(deviceElevation);

  // 機体方向（東・北・上）
  const cosE = Math.cos(e);
  const dE = cosE * Math.sin(az);
  const dN = cosE * Math.cos(az);
  const dU = Math.sin(e);

  // カメラ座標系（光軸 f・右 r・上 u）
  const fE = Math.cos(pitch) * Math.sin(hdg);
  const fN = Math.cos(pitch) * Math.cos(hdg);
  const fU = Math.sin(pitch);
  const rE = Math.cos(hdg);
  const rN = -Math.sin(hdg);
  const uE = -Math.sin(pitch) * Math.sin(hdg);
  const uN = -Math.sin(pitch) * Math.cos(hdg);
  const uU = Math.cos(pitch);

  const z = dE * fE + dN * fN + dU * fU;
  const x = dE * rE + dN * rN;
  const y = dE * uE + dN * uN + dU * uU;
  const angularDistance = toDeg(Math.acos(Math.max(-1, Math.min(1, z))));

  if (z <= 0.05) {
    // カメラの背後。位置は出せないが、どちらに振り向けばよいかは分かる
    let dirX = x / viewport.tanHalfH;
    let dirY = y / viewport.tanHalfV;
    if (Math.hypot(dirX, dirY) < 1e-6) {
      dirX = 1;
      dirY = 0;
    }
    return {
      aircraft: ac,
      relativeBearingDeg: 0,
      relativeElevationDeg: 0,
      angularDistance,
      ndcX: dirX,
      ndcY: dirY,
      screenX: 0.5,
      screenY: 0.5,
      inFront: false,
      dirX,
      dirY,
    };
  }

  const ndcX = x / z / viewport.tanHalfH;
  const ndcY = y / z / viewport.tanHalfV;

  return {
    aircraft: ac,
    relativeBearingDeg: toDeg(Math.atan(x / z)),
    relativeElevationDeg: toDeg(Math.atan(y / z)),
    angularDistance,
    ndcX,
    ndcY,
    screenX: 0.5 + ndcX / 2,
    screenY: 0.5 - ndcY / 2,
    inFront: true,
    dirX: ndcX,
    dirY: ndcY,
  };
}

function pickLockedAircraft(
  inView: readonly ARAircraftOverlay[],
  byIcao: ReadonlyMap<string, ARAircraftOverlay>,
  previousLockedIcao: string | null | undefined,
): Aircraft | null {
  const prevKey = previousLockedIcao?.trim().toLowerCase();
  const nearest = inView[0] ?? null;

  if (prevKey) {
    const prev = byIcao.get(prevKey);
    if (prev != null && inFov(prev, AR_STICKY_FOV_SCALE)) {
      if (prev.angularDistance <= AR_LOCK_EXIT_THRESHOLD) {
        if (
          nearest != null &&
          icaoKey(nearest.aircraft.icao24) !== prevKey &&
          nearest.angularDistance <= AR_LOCK_ENTER_THRESHOLD &&
          nearest.angularDistance <
            prev.angularDistance - AR_LOCK_HYSTERESIS_DEG
        ) {
          return nearest.aircraft;
        }
        return prev.aircraft;
      }
      return null;
    }
  }

  if (nearest != null && nearest.angularDistance <= AR_LOCK_ENTER_THRESHOLD) {
    return nearest.aircraft;
  }
  return null;
}

/**
 * 視野内の機体の画面位置を求める。
 * - overlays: 画面に出すマーカー（光軸に近い順、最大 AR_MAX_VISIBLE_MARKERS）
 * - edgeIndicators: 視野外の機体（近い順、最大 AR_MAX_EDGE_INDICATORS）。画面端に方向を示す
 * - locked: 照準ロック中の機体（詳細表示用）
 */
export function computeAROverlays(
  aircraftList: readonly Aircraft[],
  deviceHeading: number,
  deviceElevation: number,
  observerLat: number,
  observerLon: number,
  observerAltM: number | null | undefined,
  viewport: ARViewport,
  previousLockedIcao?: string | null,
): {
  overlays: ARAircraftOverlay[];
  edgeIndicators: ARAircraftOverlay[];
  locked: Aircraft | null;
} {
  const observerAlt = observerAltM ?? 0;
  const byIcao = new Map<string, ARAircraftOverlay>();
  const inView: ARAircraftOverlay[] = [];

  for (const ac of aircraftList) {
    const overlay = buildOverlay(
      ac,
      deviceHeading,
      deviceElevation,
      observerLat,
      observerLon,
      observerAlt,
      viewport,
    );
    if (overlay == null) continue;
    byIcao.set(icaoKey(ac.icao24), overlay);
    if (inFov(overlay, 1)) {
      inView.push(overlay);
    }
  }

  inView.sort((a, b) => a.angularDistance - b.angularDistance);

  const locked = pickLockedAircraft(inView, byIcao, previousLockedIcao);

  const visible: ARAircraftOverlay[] = [];
  const outside: ARAircraftOverlay[] = [];
  for (const overlay of byIcao.values()) {
    if (inFov(overlay, AR_VISIBLE_FOV_SCALE)) visible.push(overlay);
    else outside.push(overlay);
  }
  visible.sort((a, b) => a.angularDistance - b.angularDistance);

  const overlays = visible.slice(0, AR_MAX_VISIBLE_MARKERS);
  if (locked != null) {
    const lockedKey = icaoKey(locked.icao24);
    const lockedOverlay = byIcao.get(lockedKey);
    if (
      lockedOverlay != null &&
      !overlays.some((o) => icaoKey(o.aircraft.icao24) === lockedKey)
    ) {
      overlays.push(lockedOverlay);
    }
  }

  const shownKeys = new Set(overlays.map((o) => icaoKey(o.aircraft.icao24)));
  const edgeIndicators = outside
    .filter((o) => !shownKeys.has(icaoKey(o.aircraft.icao24)))
    .sort((a, b) => a.aircraft.distanceKm - b.aircraft.distanceKm)
    .slice(0, AR_MAX_EDGE_INDICATORS);

  return { overlays, edgeIndicators, locked };
}

/** 方位角の指数移動平均（AR用） */
export function smoothAngleDeg(prev: number, next: number, alpha: number): number {
  let diff = next - prev;
  while (diff > 180) diff -= 360;
  while (diff < -180) diff += 360;
  let out = prev + diff * alpha;
  while (out < 0) out += 360;
  while (out >= 360) out -= 360;
  return out;
}
