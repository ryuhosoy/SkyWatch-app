import type { Aircraft } from '../types';
import { haversineKm, moveByHeading } from './geo';

/** これ以上古いデータは、それ以上先まで位置を予測しない（秒） */
const MAX_EXTRAPOLATION_SEC = 60;
/** 新しいデータが届いたときの位置のずれを、この時間かけて滑らかに解消する（ms） */
const BLEND_TAU_MS = 700;
/** これ以上ずれていたらブレンドせずその場で切り替える（m） */
const MAX_BLEND_M = 3_000;
const METERS_PER_DEG_LAT = 111_320;

/**
 * 取得時点からの経過時間ぶん、機体の位置・高度を速度ベクトルで進める。
 * OpenSky の位置は十数秒ごとにしか更新されず、ジェット機は 200m/s 以上で動くため、
 * そのままだと AR マーカーが実際の機体から数km（数度）ずれてしまう。
 * あわせて、観測者の移動を反映するため距離も毎回計算し直す。
 */
export function predictAircraft(
  ac: Aircraft,
  nowMs: number,
  observerLat: number,
  observerLon: number,
): Aircraft {
  let { latitude, longitude, altitudeMeters } = ac;

  if (!ac.onGround && ac.fetchedAtMs != null) {
    const elapsedSec = (nowMs - ac.fetchedAtMs) / 1000;
    const dt = Math.max(
      0,
      Math.min(MAX_EXTRAPOLATION_SEC, (ac.dataAgeSec ?? 0) + elapsedSec),
    );

    const speed = ac.velocityMs;
    if (speed != null && speed > 0 && ac.heading != null && Number.isFinite(ac.heading)) {
      const moved = moveByHeading(latitude, longitude, ac.heading, speed * dt);
      latitude = moved.latitude;
      longitude = moved.longitude;
    }
    if (ac.verticalRate != null && Number.isFinite(ac.verticalRate)) {
      altitudeMeters = Math.max(0, altitudeMeters + ac.verticalRate * dt);
    }
  }

  return {
    ...ac,
    latitude,
    longitude,
    altitudeMeters,
    distanceKm: haversineKm(observerLat, observerLon, latitude, longitude),
  };
}

type BlendState = {
  fetchedAtMs: number | undefined;
  offLat: number;
  offLon: number;
  offAlt: number;
  shownLat: number;
  shownLon: number;
  shownAlt: number;
};

/**
 * 機体ごとの予測位置を管理する。
 * 新しいデータが届くと予測位置との間に小さなずれが出るため、
 * 直前に表示していた位置から新しい位置へ滑らかにつなぐ（マーカーが飛ばないように）。
 */
export class AircraftPredictor {
  private states = new Map<string, BlendState>();

  predict(
    ac: Aircraft,
    nowMs: number,
    dtMs: number,
    observerLat: number,
    observerLon: number,
  ): Aircraft {
    const key = ac.icao24.trim().toLowerCase();
    const base = predictAircraft(ac, nowMs, observerLat, observerLon);
    const prev = this.states.get(key);

    let offLat = 0;
    let offLon = 0;
    let offAlt = 0;

    if (prev != null) {
      if (prev.fetchedAtMs !== ac.fetchedAtMs) {
        // 新しいデータに切り替わった: 直前に表示していた位置との差を引き継ぐ
        offLat = prev.shownLat - base.latitude;
        offLon = prev.shownLon - base.longitude;
        offAlt = prev.shownAlt - base.altitudeMeters;
        const meters = Math.hypot(
          offLat * METERS_PER_DEG_LAT,
          offLon * METERS_PER_DEG_LAT * Math.cos((base.latitude * Math.PI) / 180),
        );
        if (!Number.isFinite(meters) || meters > MAX_BLEND_M) {
          offLat = 0;
          offLon = 0;
          offAlt = 0;
        }
      } else {
        const decay = Math.exp(-dtMs / BLEND_TAU_MS);
        offLat = prev.offLat * decay;
        offLon = prev.offLon * decay;
        offAlt = prev.offAlt * decay;
      }
    }

    const hasOffset = offLat !== 0 || offLon !== 0 || offAlt !== 0;
    const shown: Aircraft = hasOffset
      ? (() => {
          const latitude = base.latitude + offLat;
          const longitude = base.longitude + offLon;
          return {
            ...base,
            latitude,
            longitude,
            altitudeMeters: Math.max(0, base.altitudeMeters + offAlt),
            distanceKm: haversineKm(observerLat, observerLon, latitude, longitude),
          };
        })()
      : base;

    this.states.set(key, {
      fetchedAtMs: ac.fetchedAtMs,
      offLat,
      offLon,
      offAlt,
      shownLat: shown.latitude,
      shownLon: shown.longitude,
      shownAlt: shown.altitudeMeters,
    });
    return shown;
  }

  /** 一覧から消えた機体の状態を捨てる */
  prune(seenKeys: ReadonlySet<string>): void {
    for (const key of this.states.keys()) {
      if (!seenKeys.has(key)) this.states.delete(key);
    }
  }

  reset(): void {
    this.states.clear();
  }
}
