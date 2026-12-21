import React, { useMemo, useRef, useState, useEffect } from 'react';
import {
  View, Text, StyleSheet, TouchableOpacity, Modal, ActivityIndicator, Alert,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { MapPin, X, Crosshair, Check } from 'lucide-react-native';
import * as Location from 'expo-location';
import { useTranslation } from '../contexts/LanguageContext';

/**
 * Pick a point on a map and confirm it.
 *
 * The pin does not move - it is painted at the centre of the screen and the
 * map slides underneath it. Dragging a marker with a thumb means the thumb
 * covers the thing being aimed at, and on a 6" screen that is the difference
 * between the right building and the next street.
 *
 * Why this screen exists at all: setup used to record wherever the phone was
 * when the form opened, silently. A milkman filling it in at home registered
 * his house as his dairy, and every delivery-area calculation inherited that.
 */

const MAPBOX_TOKEN = process.env.EXPO_PUBLIC_MAPBOX_ACCESS_TOKEN || '';

// Loaded defensively: the native module is absent in web preview and in any
// build made before @rnmapbox/maps was linked. A missing map must not take
// the whole signup down, so the modal falls back to plain GPS capture.
let Mapbox: any = null;
let mapboxError: string | null = null;
try {
  Mapbox = require('@rnmapbox/maps').default;
  if (Mapbox && MAPBOX_TOKEN) Mapbox.setAccessToken(MAPBOX_TOKEN);
  else if (!MAPBOX_TOKEN) mapboxError = 'Map key missing';
} catch (_e) {
  mapboxError = 'Map not available in this build';
}

export interface PickedLocation {
  latitude: number;
  longitude: number;
}

interface Props {
  visible: boolean;
  /** Where to open the map. Falls back to the city centre when not set. */
  initialLatitude?: string | number | null;
  initialLongitude?: string | number | null;
  title?: string;
  onConfirm: (loc: PickedLocation) => void;
  onCancel: () => void;
}

// Chhatrapati Sambhajinagar - where DOOODHWALA operates. Only used when there
// is nothing better; the map opens here rather than in the middle of the sea,
// which is what [0, 0] would give.
const FALLBACK: PickedLocation = { latitude: 19.8762, longitude: 75.3433 };

const toNum = (v: string | number | null | undefined): number | null => {
  if (v === null || v === undefined || v === '') return null;
  const n = typeof v === 'number' ? v : parseFloat(v);
  return Number.isFinite(n) ? n : null;
};

export default function LocationPicker({
  visible, initialLatitude, initialLongitude, title, onConfirm, onCancel,
}: Props) {
  const { t, colors, isDark, fontFamily, fontFamilyBold } = useTranslation();
  const styles = useMemo(
    () => createStyles(colors, isDark, fontFamily, fontFamilyBold),
    [colors, isDark, fontFamily, fontFamilyBold],
  );

  const start: PickedLocation = {
    latitude: toNum(initialLatitude) ?? FALLBACK.latitude,
    longitude: toNum(initialLongitude) ?? FALLBACK.longitude,
  };

  const [centre, setCentre] = useState<PickedLocation>(start);
  const [locating, setLocating] = useState(false);
  const cameraRef = useRef<any>(null);

  // Re-open at wherever the caller now points, not at the last pick.
  //
  // defaultSettings on <Camera> does not reliably position the map: on a real
  // device this opened at latitude 4.2 - the Indian Ocean - with the longitude
  // correct, so the milkman saw featureless blue and no landmark to aim at.
  // setCamera is the same call the GPS button makes, and that one positions
  // correctly every time, so the open path uses it too. The delay is for the
  // ref: the Camera is not mounted on the tick the modal becomes visible.
  useEffect(() => {
    if (!visible) return;
    setCentre(start);
    const id = setTimeout(() => {
      cameraRef.current?.setCamera({
        centerCoordinate: [start.longitude, start.latitude],
        zoomLevel: 17,
        animationDuration: 0,
      });
    }, 300);
    return () => clearTimeout(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visible, initialLatitude, initialLongitude]);

  const recentre = (loc: PickedLocation) => {
    setCentre(loc);
    cameraRef.current?.setCamera({
      centerCoordinate: [loc.longitude, loc.latitude],
      zoomLevel: 17,
      animationDuration: 500,
    });
  };

  const useMyLocation = async () => {
    setLocating(true);
    try {
      const { status } = await Location.requestForegroundPermissionsAsync();
      if (status !== 'granted') {
        Alert.alert('Permission needed', 'Allow location access to centre the map on you.');
        return;
      }
      const pos = await Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.High });
      recentre({ latitude: pos.coords.latitude, longitude: pos.coords.longitude });
    } catch (_e) {
      Alert.alert('Could not locate you', 'Move the map to your shop instead.');
    } finally {
      setLocating(false);
    }
  };

  // The settled centre after the map stops moving. Reading it while the finger
  // is still down would fire on every frame for a value nobody has chosen yet.
  const onMapIdle = (state: any) => {
    const c = state?.properties?.center ?? state?.geometry?.coordinates;
    if (Array.isArray(c) && c.length === 2) {
      const [lng, lat] = c;
      if (Number.isFinite(lat) && Number.isFinite(lng)) setCentre({ latitude: lat, longitude: lng });
    }
  };

  const mapUnavailable = !Mapbox || mapboxError;

  return (
    <Modal visible={visible} animationType="slide" onRequestClose={onCancel}>
      <SafeAreaView style={styles.root} edges={['top', 'bottom']}>
        <View style={styles.header}>
          <TouchableOpacity onPress={onCancel} style={styles.headerBtn} hitSlop={10}>
            <X size={22} color={colors.foreground} />
          </TouchableOpacity>
          <Text style={styles.headerTitle} numberOfLines={1}>
            {title || t('whereIsDairy')}
          </Text>
          <View style={styles.headerBtn} />
        </View>

        {mapUnavailable ? (
          <View style={styles.fallback}>
            <MapPin size={40} color={colors.mutedForeground} />
            <Text style={styles.fallbackTitle}>{t('mapUnavailable')}</Text>
            <Text style={styles.fallbackBody}>{t('mapFallbackBody')}</Text>
            <TouchableOpacity style={styles.fallbackBtn} onPress={useMyLocation} disabled={locating}>
              {locating
                ? <ActivityIndicator size="small" color="#fff" />
                : <Text style={styles.fallbackBtnText}>{t('useMyPosition')}</Text>}
            </TouchableOpacity>
          </View>
        ) : (
          <View style={styles.mapWrap}>
            <Mapbox.MapView
              style={StyleSheet.absoluteFillObject}
              styleURL={Mapbox.StyleURL?.Street}
              onMapIdle={onMapIdle}
              logoEnabled={false}
              attributionPosition={{ bottom: 8, right: 8 }}
              scaleBarEnabled={false}
            >
              <Mapbox.Camera
                ref={cameraRef}
                defaultSettings={{
                  centerCoordinate: [start.longitude, start.latitude],
                  zoomLevel: 17,
                }}
              />
            </Mapbox.MapView>

            {/* Painted over the map's centre, never touchable, so the map
                receives every gesture that lands on it. */}
            <View style={styles.pinLayer} pointerEvents="none">
              <MapPin size={40} color="#22406E" fill="#22406E" />
              <View style={styles.pinShadow} />
            </View>

            <TouchableOpacity style={styles.gpsBtn} onPress={useMyLocation} disabled={locating}>
              {locating
                ? <ActivityIndicator size="small" color="#22406E" />
                : <Crosshair size={20} color="#22406E" />}
            </TouchableOpacity>
          </View>
        )}

        <View style={styles.footer}>
          <Text style={styles.hint}>
            {t('movePinHint')}
          </Text>
          <Text style={styles.coords}>
            {centre.latitude.toFixed(6)}, {centre.longitude.toFixed(6)}
          </Text>
          <TouchableOpacity
            style={styles.confirmBtn}
            onPress={() => onConfirm(centre)}
            activeOpacity={0.85}
          >
            <Check size={18} color="#fff" />
            <Text style={styles.confirmText}>{t('confirmLocation')}</Text>
          </TouchableOpacity>
        </View>
      </SafeAreaView>
    </Modal>
  );
}

const createStyles = (colors: any, isDark: boolean, fontFamily: string, fontFamilyBold: string) =>
  StyleSheet.create({
    root: { flex: 1, backgroundColor: colors.background },
    header: {
      flexDirection: 'row', alignItems: 'center', paddingHorizontal: 8, paddingVertical: 10,
      borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: colors.border,
    },
    headerBtn: { width: 40, height: 40, alignItems: 'center', justifyContent: 'center' },
    headerTitle: {
      flex: 1, textAlign: 'center', fontSize: 17, color: colors.foreground,
      fontFamily: fontFamilyBold, fontWeight: '700',
    },
    mapWrap: { flex: 1, overflow: 'hidden' },
    pinLayer: {
      ...StyleSheet.absoluteFillObject,
      alignItems: 'center', justifyContent: 'center',
      // The point of the pin sits at the centre, not the middle of the icon.
      paddingBottom: 40,
    },
    pinShadow: {
      width: 10, height: 4, borderRadius: 5, marginTop: -2,
      backgroundColor: 'rgba(0,0,0,0.25)',
    },
    gpsBtn: {
      position: 'absolute', right: 16, bottom: 16,
      width: 46, height: 46, borderRadius: 23,
      alignItems: 'center', justifyContent: 'center',
      backgroundColor: isDark ? colors.card : '#fff',
      shadowColor: '#000', shadowOpacity: 0.2, shadowRadius: 4,
      shadowOffset: { width: 0, height: 2 }, elevation: 4,
    },
    footer: {
      paddingHorizontal: 16, paddingTop: 12, paddingBottom: 8,
      borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: colors.border,
      backgroundColor: colors.background,
    },
    hint: { fontSize: 13, color: colors.mutedForeground, fontFamily, textAlign: 'center' },
    coords: {
      fontSize: 12, color: colors.mutedForeground, fontFamily,
      textAlign: 'center', marginTop: 4, marginBottom: 10,
    },
    confirmBtn: {
      flexDirection: 'row', alignItems: 'center', justifyContent: 'center',
      backgroundColor: '#22406E', paddingVertical: 14, borderRadius: 12, gap: 8,
    },
    confirmText: { color: '#fff', fontSize: 16, fontFamily: fontFamilyBold, fontWeight: '700' },
    fallback: { flex: 1, alignItems: 'center', justifyContent: 'center', padding: 32, gap: 10 },
    fallbackTitle: { fontSize: 17, color: colors.foreground, fontFamily: fontFamilyBold },
    fallbackBody: {
      fontSize: 14, color: colors.mutedForeground, fontFamily, textAlign: 'center',
    },
    fallbackBtn: {
      marginTop: 12, backgroundColor: '#22406E',
      paddingVertical: 12, paddingHorizontal: 20, borderRadius: 12,
    },
    fallbackBtnText: { color: '#fff', fontSize: 15, fontFamily: fontFamilyBold },
  });
