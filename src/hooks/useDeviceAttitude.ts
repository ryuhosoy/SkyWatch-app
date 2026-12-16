import { useEffect, useRef, useState, type MutableRefObject } from 'react';
import { Platform } from 'react-native';
import { DeviceMotion } from 'expo-sensors';
import * as Location from 'expo-location';

/** センサー更新間隔（ms）。AR マーカーを滑らかに追従させるため短くする */
const SENSOR_INTERVAL_MS = 33;
/** コンパスへの追従の時定数（ms）。長いほどコンパスのノイズを拾わない */
const COMPASS_TAU_MS = 1200;
/** 向きが大きくずれているときは素早くコンパスに合わせる */
const COMPASS_FAST_TAU_MS = 250;
const COMPASS_FAST_ERROR_DEG = 25;
/** ジャイロが取れないときのコンパス追従の時定数（ms） */
const NO_GYRO_TAU_MS = 250;

/**
 * 重力ベクトル（端末座標系・下向き）から、背面カメラの光軸の仰角を求める。
 * 0°＝水平、正の値＝上空方向、-90°＝真下、+90°＝真上。
 *
 * 端末座標系は x=右, y=画面上, z=画面から手前。
 * 縦持ちでカメラを水平に向けると重力は y 軸のみ（gz=0）、
 * カメラを真上に向ける（画面が地面側）と gz=+|g| になる。
 */
export function elevationDegFromGravity(gx: number, gy: number, gz: number): number | null {
  const norm = Math.hypot(gx, gy, gz);
  if (!Number.isFinite(norm) || norm < 1e-3) return null;
  const ratio = Math.max(-1, Math.min(1, gz / norm));
  return (Math.asin(ratio) * 180) / Math.PI;
}

function normalizeDeg(deg: number): number {
  let out = deg % 360;
  if (out < 0) out += 360;
  return out;
}

/** to - from を -180〜180 に正規化した値 */
function signedDiffDeg(to: number, from: number): number {
  let diff = (to - from) % 360;
  if (diff > 180) diff -= 360;
  if (diff < -180) diff += 360;
  return diff;
}

export type DeviceAttitude = {
  /** カメラの仰角（度、水平=0・上が正）。未取得時は null */
  elevationRef: MutableRefObject<number | null>;
  /** カメラが向いている方位（度、真北=0・時計回り）。未取得時は null */
  headingRef: MutableRefObject<number | null>;
  /** 仰角と方位の両方が取れたか */
  ready: boolean;
};

/**
 * 端末の向き（方位・仰角）を滑らかに取得する。
 * - 仰角: 重力ベクトルから算出
 * - 方位: ジャイロで素早く追従し、コンパスで少しずつ補正する（相補フィルタ）。
 *   コンパスだけだと数度単位でガタつくため、AR マーカーが震える原因になる。
 */
export function useDeviceAttitude(enabled: boolean): DeviceAttitude {
  const elevationRef = useRef<number | null>(null);
  const headingRef = useRef<number | null>(null);
  const [ready, setReady] = useState(false);

  useEffect(() => {
    if (!enabled) {
      elevationRef.current = null;
      headingRef.current = null;
      setReady(false);
      return;
    }

    let cancelled = false;
    let motionSub: { remove: () => void } | null = null;
    let headingSub: { remove: () => void } | null = null;

    let compass: number | null = null;
    let fused: number | null = null;
    let lastAt: number | null = null;
    let notifiedReady = false;

    void Location.watchHeadingAsync((update) => {
      const deg = update.trueHeading >= 0 ? update.trueHeading : update.magHeading;
      if (Number.isFinite(deg) && deg >= 0) {
        compass = deg;
      }
    })
      .then((sub) => {
        if (cancelled) sub.remove();
        else headingSub = sub;
      })
      .catch(() => {
        // 位置情報の権限がない場合などは方位が取れない（準備完了にならない）
      });

    DeviceMotion.setUpdateInterval(SENSOR_INTERVAL_MS);
    void DeviceMotion.isAvailableAsync().then((available) => {
      if (!available || cancelled) return;
      motionSub = DeviceMotion.addListener((data) => {
        const incl = data.accelerationIncludingGravity;
        if (incl == null) return;

        // `acceleration` は重力を除いたユーザー加速度。
        // 「重力を含む加速度 − ユーザー加速度」で、動いている最中も純粋な重力成分が得られる。
        const user = data.acceleration;
        const gx = incl.x - (user?.x ?? 0);
        const gy = incl.y - (user?.y ?? 0);
        const gz = incl.z - (user?.z ?? 0);

        const elevation = elevationDegFromGravity(gx, gy, gz);
        if (elevation == null) return;
        elevationRef.current = elevation;

        const now = Date.now();
        const dtMs =
          lastAt == null ? SENSOR_INTERVAL_MS : Math.min(250, Math.max(1, now - lastAt));
        lastAt = now;

        if (compass != null) {
          if (fused == null) {
            fused = compass;
          } else {
            // ジャイロ: 鉛直軸まわりの回転速度ぶんだけ方位を進める。
            // 端末座標系の角速度のうち、鉛直上向き成分が方位の変化（反時計回りが正 → 方位は減る）。
            let hasGyro = false;
            const rr = data.rotationRate;
            if (rr != null) {
              // expo-sensors の rotationRate は iOS と Android で軸の割り当てが異なる
              const [wx, wy, wz] =
                Platform.OS === 'ios'
                  ? [rr.gamma, rr.beta, rr.alpha]
                  : [rr.alpha, rr.beta, rr.gamma];
              const norm = Math.hypot(gx, gy, gz);
              const upRate = -(wx * gx + wy * gy + wz * gz) / norm; // deg/s
              if (norm > 1e-3 && Number.isFinite(upRate)) {
                fused = normalizeDeg(fused - upRate * (dtMs / 1000));
                hasGyro = true;
              }
            }

            // コンパス: 長めの時定数でゆっくり合わせる
            const error = signedDiffDeg(compass, fused);
            const tau = !hasGyro
              ? NO_GYRO_TAU_MS
              : Math.abs(error) > COMPASS_FAST_ERROR_DEG
                ? COMPASS_FAST_TAU_MS
                : COMPASS_TAU_MS;
            fused = normalizeDeg(fused + error * (1 - Math.exp(-dtMs / tau)));
          }
          headingRef.current = fused;
        }

        if (!notifiedReady && headingRef.current != null) {
          notifiedReady = true;
          setReady(true);
        }
      });
    });

    return () => {
      cancelled = true;
      motionSub?.remove();
      headingSub?.remove();
      elevationRef.current = null;
      headingRef.current = null;
    };
  }, [enabled]);

  return { elevationRef, headingRef, ready };
}
