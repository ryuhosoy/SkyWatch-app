import React, { useMemo, useState } from 'react';
import {
  View,
  Text,
  StyleSheet,
  TouchableOpacity,
  Pressable,
  type LayoutChangeEvent,
} from 'react-native';
import { CameraView, useCameraPermissions } from 'expo-camera';
import { MaterialIcons } from '@expo/vector-icons';
import type { Aircraft, Coordinates } from '../types';
import { t } from '../i18n';
import { useDeviceAttitude } from '../hooks/useDeviceAttitude';
import { useARTrackingState } from '../hooks/useARTrackingState';
import { createARViewport, type ARAircraftOverlay } from '../utils/arPointing';
import AircraftPopup from './AircraftPopup';

const COLORS = {
  bg: '#060B18',
  cyan: '#00D4FF',
  orange: '#FF6B35',
  muted: '#4A7A9B',
  white: '#E8F4F8',
} as const;

const MARKER_WIDTH = 120;
const MARKER_RING_SIZE = 38;

/** 視野外インジケーターの配置領域（画面端からの余白） */
const EDGE_INSET_X = 56;
const EDGE_INSET_TOP = 120;
const EDGE_INSET_BOTTOM = 150;
const EDGE_CHIP_WIDTH = 104;
const EDGE_CHIP_HEIGHT = 40;

/** 位置が毎フレーム変わるため、ポップアップは機体が変わったときだけ再描画する */
const MemoAircraftPopup = React.memo(AircraftPopup);

/**
 * 視野外の機体の方向を、画面端の位置と矢印の角度に変換する。
 * dirX/dirY は画面中心から見た機体の向き（右が +X、上が +Y）。
 */
function edgePlacement(
  dirX: number,
  dirY: number,
  width: number,
  height: number,
): { x: number; y: number; angleDeg: number } {
  const ux = dirX;
  const uy = -dirY; // 画面座標は下が +Y
  const len = Math.hypot(ux, uy) || 1;
  const nx = ux / len;
  const ny = uy / len;

  const left = EDGE_INSET_X;
  const right = Math.max(left + 1, width - EDGE_INSET_X);
  const top = EDGE_INSET_TOP;
  const bottom = Math.max(top + 1, height - EDGE_INSET_BOTTOM);
  const cx = (left + right) / 2;
  const cy = (top + bottom) / 2;
  const halfW = (right - left) / 2;
  const halfH = (bottom - top) / 2;

  const tx = Math.abs(nx) > 1e-6 ? halfW / Math.abs(nx) : Infinity;
  const ty = Math.abs(ny) > 1e-6 ? halfH / Math.abs(ny) : Infinity;
  const t = Math.min(tx, ty);

  return {
    x: cx + nx * t,
    y: cy + ny * t,
    angleDeg: (Math.atan2(nx, -ny) * 180) / Math.PI,
  };
}

function flightLabel(item: ARAircraftOverlay): string {
  return item.aircraft.flightNumber || item.aircraft.callsign;
}

type SkyARViewProps = {
  location: Coordinates | null;
  /** 地図側で取得した方位。AR 内では独自にセンサー融合した方位を使うため、状態表示にのみ使う */
  heading: number | null;
  aircraft: readonly Aircraft[];
  onClose: () => void;
};

export default function SkyARView({
  location,
  heading,
  aircraft,
  onClose,
}: SkyARViewProps): React.JSX.Element {
  const [permission, requestPermission] = useCameraPermissions();
  const { elevationRef, headingRef, ready: attitudeReady } = useDeviceAttitude(true);
  // マーカーの座標計算は、実際にカメラ映像が出ている領域のサイズで行う
  const [size, setSize] = useState({ width: 0, height: 0 });
  const viewport = useMemo(
    () => createARViewport(size.width, size.height),
    [size.width, size.height],
  );

  const { overlays, edgeIndicators, locked, lockUiActive } = useARTrackingState({
    location,
    headingRef,
    elevationRef,
    aircraft,
    viewport,
  });

  const handleLayout = (e: LayoutChangeEvent): void => {
    const { width, height } = e.nativeEvent.layout;
    setSize((prev) =>
      prev.width === width && prev.height === height ? prev : { width, height },
    );
  };
  const { width, height } = size;

  // 毎フレーム再描画されても、カメラのネイティブビューは作り直さない
  const camera = useMemo(
    () => <CameraView style={StyleSheet.absoluteFill} facing="back" />,
    [],
  );

  if (permission == null) {
    return (
      <View style={[styles.root, styles.centered]}>
        <Text style={styles.hintText}>{t('arCameraLoading')}</Text>
      </View>
    );
  }

  if (!permission.granted) {
    return (
      <View style={[styles.root, styles.centered, styles.permissionPanel]}>
        <MaterialIcons name="photo-camera" size={40} color={COLORS.cyan} />
        <Text style={styles.permissionText}>{t('arCameraPermission')}</Text>
        <Pressable style={styles.permissionBtn} onPress={() => void requestPermission()}>
          <Text style={styles.permissionBtnText}>{t('arGrantCamera')}</Text>
        </Pressable>
        <TouchableOpacity style={styles.backBtn} onPress={onClose}>
          <Text style={styles.backBtnText}>{t('arClose')}</Text>
        </TouchableOpacity>
      </View>
    );
  }

  const sensorsReady =
    attitudeReady && location != null && width > 0 && height > 0;
  const lockedKey = locked?.icao24.trim().toLowerCase() ?? null;

  return (
    <View style={styles.root} onLayout={handleLayout}>
      {camera}

      <View style={styles.overlay} pointerEvents="box-none">
        <View style={styles.topBar}>
          <TouchableOpacity
            style={styles.topBtn}
            onPress={onClose}
            accessibilityRole="button"
            accessibilityLabel={t('arClose')}
          >
            <MaterialIcons name="map" size={22} color={COLORS.cyan} />
          </TouchableOpacity>
          <Text style={styles.topTitle}>{t('arTitle')}</Text>
          <View style={styles.topBtnSpacer} />
        </View>

        {!sensorsReady ? (
          <View style={styles.statusChip}>
            <Text style={styles.statusChipText}>
              {heading == null ? t('arNoHeading') : t('arCalibrating')}
            </Text>
          </View>
        ) : lockUiActive ? (
          <View style={[styles.statusChip, styles.statusChipLocked]}>
            <MaterialIcons name="gps-fixed" size={14} color={COLORS.orange} />
            <Text style={styles.statusChipLockedText}>{t('arLocked')}</Text>
          </View>
        ) : (
          <View style={styles.statusChip}>
            <Text style={styles.statusChipText}>{t('arHint')}</Text>
          </View>
        )}

        <View style={styles.reticle} pointerEvents="none">
          <View style={styles.reticleH} />
          <View style={styles.reticleV} />
        </View>

        {sensorsReady
          ? edgeIndicators.map((item) => {
              const key = item.aircraft.icao24.trim().toLowerCase();
              const { x, y, angleDeg } = edgePlacement(
                item.dirX,
                item.dirY,
                width,
                height,
              );
              return (
                <View
                  key={`edge-${key}`}
                  style={[
                    styles.edgeChip,
                    {
                      transform: [
                        { translateX: x - EDGE_CHIP_WIDTH / 2 },
                        { translateY: y - EDGE_CHIP_HEIGHT / 2 },
                      ],
                    },
                  ]}
                  pointerEvents="none"
                >
                  <MaterialIcons
                    name="navigation"
                    size={20}
                    color={COLORS.cyan}
                    style={{ transform: [{ rotate: `${angleDeg}deg` }] }}
                  />
                  <View style={styles.edgeChipTextWrap}>
                    <Text style={styles.edgeChipCallsign} numberOfLines={1}>
                      {flightLabel(item)}
                    </Text>
                    <Text style={styles.edgeChipMeta} numberOfLines={1}>
                      {item.aircraft.distanceKm.toFixed(1)}km ·{' '}
                      {Math.round(item.aircraft.altitudeMeters / 100) / 10}km↑
                    </Text>
                  </View>
                </View>
              );
            })
          : null}

        {sensorsReady
          ? overlays.map((item) => {
              const key = item.aircraft.icao24.trim().toLowerCase();
              const isLocked = key === lockedKey;
              // リングの中心を機体の位置に合わせ、ラベルはその下に置く。
              // 位置は left/top ではなく transform で動かし、レイアウト計算を避ける
              const x = item.screenX * width - MARKER_WIDTH / 2;
              const y = item.screenY * height - MARKER_RING_SIZE / 2;
              return (
                <View
                  key={key}
                  style={[
                    styles.marker,
                    { transform: [{ translateX: x }, { translateY: y }] },
                  ]}
                  pointerEvents="none"
                >
                  <View style={[styles.markerRing, isLocked && styles.markerRingLocked]}>
                    <MaterialIcons
                      name="flight"
                      size={16}
                      color={isLocked ? COLORS.orange : COLORS.cyan}
                      style={styles.markerIcon}
                    />
                  </View>
                  <View style={[styles.markerLabel, isLocked && styles.markerLabelLocked]}>
                    <Text
                      style={[styles.markerCallsign, isLocked && styles.markerCallsignLocked]}
                      numberOfLines={1}
                    >
                      {flightLabel(item)}
                    </Text>
                    <Text style={styles.markerMeta} numberOfLines={1}>
                      {isLocked
                        ? `${Math.round(item.aircraft.altitudeMeters).toLocaleString()}m · ${item.aircraft.distanceKm.toFixed(1)}km`
                        : `${item.aircraft.distanceKm.toFixed(1)}km`}
                    </Text>
                  </View>
                </View>
              );
            })
          : null}

        {lockUiActive && locked != null ? (
          <MemoAircraftPopup
            aircraft={locked}
            label={t('arLocked')}
            onClose={undefined}
          />
        ) : null}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
    backgroundColor: COLORS.bg,
  },
  centered: {
    alignItems: 'center',
    justifyContent: 'center',
    padding: 24,
    gap: 12,
  },
  overlay: {
    ...StyleSheet.absoluteFillObject,
  },
  topBar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 8,
    paddingTop: 4,
    paddingBottom: 8,
  },
  topBtn: {
    width: 44,
    height: 44,
    borderRadius: 22,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: 'rgba(6, 11, 24, 0.85)',
    borderWidth: 1,
    borderColor: 'rgba(0, 212, 255, 0.45)',
  },
  topBtnSpacer: {
    width: 44,
  },
  topTitle: {
    color: COLORS.white,
    fontSize: 14,
    fontWeight: '700',
    letterSpacing: 1,
    fontFamily: 'monospace',
  },
  statusChip: {
    alignSelf: 'center',
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: 20,
    backgroundColor: 'rgba(6, 11, 24, 0.75)',
    borderWidth: 1,
    borderColor: 'rgba(74, 122, 155, 0.6)',
  },
  statusChipLocked: {
    borderColor: COLORS.orange,
  },
  statusChipText: {
    color: COLORS.muted,
    fontSize: 12,
    fontFamily: 'monospace',
  },
  statusChipLockedText: {
    color: COLORS.orange,
    fontSize: 12,
    fontWeight: '600',
    fontFamily: 'monospace',
  },
  reticle: {
    position: 'absolute',
    left: '50%',
    top: '50%',
    width: 48,
    height: 48,
    marginLeft: -24,
    marginTop: -24,
  },
  reticleH: {
    position: 'absolute',
    left: 6,
    right: 6,
    top: 23,
    height: 2,
    backgroundColor: 'rgba(0, 212, 255, 0.85)',
    borderRadius: 1,
  },
  reticleV: {
    position: 'absolute',
    top: 6,
    bottom: 6,
    left: 23,
    width: 2,
    backgroundColor: 'rgba(0, 212, 255, 0.85)',
    borderRadius: 1,
  },
  marker: {
    position: 'absolute',
    left: 0,
    top: 0,
    width: MARKER_WIDTH,
    alignItems: 'center',
  },
  edgeChip: {
    position: 'absolute',
    left: 0,
    top: 0,
    width: EDGE_CHIP_WIDTH,
    height: EDGE_CHIP_HEIGHT,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 8,
    borderRadius: 10,
    backgroundColor: 'rgba(6, 11, 24, 0.82)',
    borderWidth: 1,
    borderColor: 'rgba(0, 212, 255, 0.6)',
  },
  edgeChipTextWrap: {
    flex: 1,
  },
  edgeChipCallsign: {
    color: COLORS.cyan,
    fontSize: 11,
    fontWeight: '700',
    fontFamily: 'monospace',
  },
  edgeChipMeta: {
    color: COLORS.muted,
    fontSize: 9,
    fontFamily: 'monospace',
  },
  markerRing: {
    width: MARKER_RING_SIZE,
    height: MARKER_RING_SIZE,
    borderRadius: MARKER_RING_SIZE / 2,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: 'rgba(6, 11, 24, 0.35)',
    borderWidth: 1.5,
    borderColor: 'rgba(0, 212, 255, 0.85)',
  },
  markerRingLocked: {
    borderColor: COLORS.orange,
    backgroundColor: 'rgba(30, 14, 8, 0.45)',
  },
  markerLabel: {
    marginTop: 4,
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: 6,
    alignItems: 'center',
    backgroundColor: 'rgba(6, 11, 24, 0.82)',
    borderWidth: 1,
    borderColor: 'rgba(0, 212, 255, 0.55)',
  },
  markerLabelLocked: {
    borderColor: COLORS.orange,
    backgroundColor: 'rgba(30, 14, 8, 0.88)',
  },
  markerIcon: {
    transform: [{ rotate: '-45deg' }],
  },
  markerCallsign: {
    color: COLORS.cyan,
    fontSize: 13,
    fontWeight: '700',
    fontFamily: 'monospace',
  },
  markerCallsignLocked: {
    color: COLORS.orange,
  },
  markerMeta: {
    color: COLORS.muted,
    fontSize: 10,
    fontFamily: 'monospace',
    marginTop: 2,
  },
  permissionPanel: {
    gap: 16,
  },
  permissionText: {
    color: COLORS.white,
    fontSize: 14,
    textAlign: 'center',
    lineHeight: 20,
  },
  permissionBtn: {
    borderWidth: 1,
    borderColor: COLORS.cyan,
    borderRadius: 8,
    paddingHorizontal: 20,
    paddingVertical: 10,
  },
  permissionBtnText: {
    color: COLORS.cyan,
    fontSize: 14,
    fontWeight: '600',
  },
  backBtn: {
    marginTop: 8,
  },
  backBtnText: {
    color: COLORS.muted,
    fontSize: 13,
  },
  hintText: {
    color: COLORS.muted,
    fontSize: 13,
  },
});