"use client";

import { useEffect } from "react";
import {
  CircleMarker,
  GeoJSON,
  LayersControl,
  MapContainer,
  Polygon,
  TileLayer,
  Tooltip,
  ZoomControl,
  useMap,
} from "react-leaflet";
import type { Feature, Polygon as GeoPolygon } from "geojson";
import type { Reserve } from "../types";
import type { Ring } from "../lib/replay";

export type VillageStatus = "safe" | "watch" | "warning";

export interface MapVillage {
  id: number;
  name: string | null;
  lat: number;
  lng: number;
  status: VillageStatus;
  selected: boolean;
}

export interface MapDetection {
  id: number;
  lat: number;
  lng: number;
  /** ignition = the pass that starts the replay; hit / miss = a later pass checked against the forecast. */
  kind: "ignition" | "hit" | "miss";
  label: string;
}

interface ReplayMapProps {
  reserve: Reserve | null;
  fastRings: Ring[];
  slowRings: Ring[];
  detections: MapDetection[];
  villages: MapVillage[];
  /** [[south, west], [north, east]] */
  bounds: [[number, number], [number, number]] | null;
  /** Each time this number goes up, the map zooms back to show every fire. */
  fitSignal: number;
  onSelectVillage: (id: number) => void;
}

/** Zooms the map to the fires whenever `signal` changes (but not on the first render). */
function FitOnSignal({
  signal,
  bounds,
  options,
}: {
  signal: number;
  bounds: [[number, number], [number, number]] | null;
  options: { padding?: [number, number]; paddingTopLeft?: [number, number]; paddingBottomRight?: [number, number] };
}) {
  const map = useMap();
  useEffect(() => {
    if (signal > 0 && bounds) map.fitBounds(bounds, options);
    // Only a new signal should move the map, not a change of bounds or options.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [signal]);
  return null;
}

const toLatLng = (ring: Ring): [number, number][] => ring.map(([lng, lat]) => [lat, lng]);

const DETECTION_STYLE = {
  ignition: { fill: "#ff7a2f", stroke: "#fff3e8", radius: 8 },
  hit: { fill: "#5fd38d", stroke: "#ffffff", radius: 7 },
  miss: { fill: "#e879f9", stroke: "#ffffff", radius: 7 },
} as const;

const VILLAGE_STYLE = {
  warning: { fill: "#ff5a4d", stroke: "#ffffff", radius: 8 },
  watch: { fill: "#fcc34a", stroke: "#ffffff", radius: 7 },
  safe: { fill: "#241c33", stroke: "#cfc7dc", radius: 4 },
} as const;

export default function ReplayMap({
  reserve,
  fastRings,
  slowRings,
  detections,
  villages,
  bounds,
  fitSignal,
  onSelectVillage,
}: ReplayMapProps) {
  // On wide screens the panels float over the map, so keep the fires clear of them.
  // This component only runs in the browser (ssr: false), so window is safe to read.
  const narrow = window.innerWidth <= 900;
  const fitOptions = narrow
    ? { padding: [24, 24] as [number, number] }
    : {
        paddingTopLeft: [400, 60] as [number, number],
        paddingBottomRight: [360, 190] as [number, number],
      };
  return (
    <MapContainer
      {...(bounds
        ? { bounds, boundsOptions: fitOptions }
        : { center: [-15.35, 35.3] as [number, number], zoom: 10 })}
      zoomControl={false}
      scrollWheelZoom
      style={{ height: "100%", width: "100%" }}
    >
      <FitOnSignal signal={fitSignal} bounds={bounds} options={fitOptions} />
      <ZoomControl position="bottomright" />
      <LayersControl position="bottomright">
        <LayersControl.BaseLayer checked name="Satellite">
          <TileLayer
            attribution="Tiles &copy; Esri, Maxar, Earthstar Geographics"
            url="https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}"
          />
        </LayersControl.BaseLayer>
        <LayersControl.BaseLayer name="Street map">
          <TileLayer
            attribution='&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors'
            url="https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png"
          />
        </LayersControl.BaseLayer>
      </LayersControl>

      {reserve && (
        <GeoJSON
          data={
            {
              type: "Feature",
              properties: { name: reserve.name },
              geometry: {
                type: "Polygon",
                coordinates: reserve.geom.coordinates as GeoPolygon["coordinates"],
              },
            } as Feature<GeoPolygon>
          }
          style={{ color: "#7fd8ee", weight: 2, fillOpacity: 0.05 }}
        />
      )}

      {/* Slow case: dashed cool outline. Fast case: solid ember, filled. Both are estimates. */}
      {slowRings.map((ring, index) => (
        <Polygon
          key={`slow-${index}`}
          positions={toLatLng(ring)}
          pathOptions={{ color: "#7fd8ee", weight: 2, dashArray: "7 6", fillColor: "#7fd8ee", fillOpacity: 0.16 }}
        />
      ))}
      {fastRings.map((ring, index) => (
        <Polygon
          key={`fast-${index}`}
          positions={toLatLng(ring)}
          pathOptions={{ color: "#ff7a2f", weight: 2, fillColor: "#ff7a2f", fillOpacity: 0.2 }}
        />
      ))}

      {villages.map((village) => {
        const style = VILLAGE_STYLE[village.status];
        return (
          <CircleMarker
            key={`${village.id}-${village.status}`}
            center={[village.lat, village.lng]}
            radius={village.selected ? style.radius + 3 : style.radius}
            pathOptions={{ color: village.selected ? "#ffffff" : style.stroke, weight: 2, fillColor: style.fill, fillOpacity: 0.95 }}
            eventHandlers={{ click: () => onSelectVillage(village.id) }}
          >
            {/* Names show on hover only: a permanent label sat on top of the starting fire. The selected village keeps its white ring. */}
            <Tooltip direction="top" offset={[0, -6]}>
              {village.name ?? "Unnamed settlement"}
            </Tooltip>
          </CircleMarker>
        );
      })}

      {detections.map((detection) => {
        const style = DETECTION_STYLE[detection.kind];
        return (
          <CircleMarker
            key={`${detection.kind}-${detection.id}`}
            center={[detection.lat, detection.lng]}
            radius={style.radius}
            pathOptions={{ color: style.stroke, weight: 2, fillColor: style.fill, fillOpacity: 1 }}
          >
            <Tooltip direction="top">{detection.label}</Tooltip>
          </CircleMarker>
        );
      })}
    </MapContainer>
  );
}
