import { ToolUsageError } from './tool-errors.js';
import { isRecord } from './tool-schema.js';
import { readJsonResponse, ResponseSizeLimitError } from '../response-body.js';

const MCP_URL = 'https://mapstools.googleapis.com/mcp';
const DEFAULT_TIMEOUT_MS = 20_000;
const RESPONSE_LIMIT = 1024 * 1024;
const DEFAULT_LANGUAGE = 'zh-TW';

export type MapsConfig = {
  apiKey: string;
  timeoutMs?: number;
};

const WAYPOINT_DESC = 'Address/place name, "place_id:<id>", or "lat,lng" coordinates.';

export const mapsDefinitions = [
  {
    type: 'function', name: 'maps_search_places',
    description: 'Search Google Maps places, businesses, addresses, ratings, opening hours, phone numbers and links. Include location in text_query or supply latitude/longitude bias.',
    parameters: {
      type: 'object', properties: {
        text_query: { type: 'string', minLength: 1 },
        latitude: { type: 'number', minimum: -90, maximum: 90 },
        longitude: { type: 'number', minimum: -180, maximum: 180 },
        radius_meters: { type: 'number', minimum: 1, maximum: 50000 },
        language_code: { type: 'string', minLength: 2, description: 'BCP-47 language code; defaults to zh-TW.' },
        region_code: { type: 'string', pattern: '^[A-Za-z]{2}$', description: 'Two-letter CLDR region code, e.g. TW, JP, US.' },
        page_size: { type: 'integer', minimum: 1, maximum: 10, default: 5 },
        include_extended_details: { type: 'boolean', description: 'Include extended qualitative insights, busyness, EV chargers or gas prices.' },
      }, required: ['text_query'], additionalProperties: false,
    },
  },
  {
    type: 'function', name: 'maps_compute_routes',
    description: 'Compute travel distance and duration between origin and destination (optionally through intermediate stops). Returns retrieval_token for maps_search_along_route.',
    parameters: {
      type: 'object', properties: {
        origin: { type: 'string', minLength: 1, description: WAYPOINT_DESC },
        destination: { type: 'string', minLength: 1, description: WAYPOINT_DESC },
        intermediate_waypoints: { type: 'array', items: { type: 'string', minLength: 1 }, maxItems: 25, description: 'Ordered intermediate stops; not supported with TRANSIT.' },
        travel_mode: { type: 'string', enum: ['DRIVE', 'WALK', 'TWO_WHEELER', 'BICYCLE', 'TRANSIT'] },
        departure_time: { type: 'string', minLength: 1, description: 'RFC3339 timestamp with offset, e.g. 2026-12-29T09:00:00+08:00.' },
        arrival_time: { type: 'string', minLength: 1, description: 'RFC3339 timestamp with offset; mutually exclusive with departure_time.' },
        routing_preference: { type: 'string', enum: ['TRAFFIC_UNAWARE', 'TRAFFIC_AWARE_OPTIMAL'] },
        compute_alternative_routes: { type: 'boolean' },
      }, required: ['origin', 'destination'], additionalProperties: false,
    },
  },
  {
    type: 'function', name: 'maps_search_along_route',
    description: 'Find places along a travel route with detour distance and duration. Provide either retrieval_token (from maps_compute_routes) or both origin and destination.',
    parameters: {
      type: 'object', properties: {
        text_query: { type: 'string', minLength: 1 },
        retrieval_token: { type: 'string', minLength: 1 },
        origin: { type: 'string', minLength: 1, description: WAYPOINT_DESC },
        destination: { type: 'string', minLength: 1, description: WAYPOINT_DESC },
        travel_mode: { type: 'string', enum: ['DRIVE', 'WALK', 'BICYCLE'] },
        routing_preference: { type: 'string', enum: ['TRAFFIC_UNAWARE', 'TRAFFIC_AWARE_OPTIMAL'] },
        include_extended_details: { type: 'boolean' },
        language_code: { type: 'string', minLength: 2, description: 'BCP-47 language code; defaults to zh-TW.' },
        region_code: { type: 'string', pattern: '^[A-Za-z]{2}$' },
      }, required: ['text_query'], additionalProperties: false,
    },
  },
  {
    type: 'function', name: 'maps_resolve',
    description: 'Resolve up to 20 Google Maps sharing URLs (urls) OR specific place names/addresses (queries) into canonical Place IDs and a save_to_maps_url list link. Provide either urls or queries.',
    parameters: {
      type: 'object', properties: {
        urls: { type: 'array', items: { type: 'string', minLength: 1 }, minItems: 1, maxItems: 20 },
        queries: { type: 'array', items: { type: 'string', minLength: 1 }, minItems: 1, maxItems: 20 },
        region_code: { type: 'string', pattern: '^[A-Za-z]{2}$', description: 'Optional region bias for queries.' },
      }, required: [], additionalProperties: false,
    },
  },
  {
    type: 'function', name: 'maps_environment',
    description: 'Look up Google Maps weather, air quality (AQI & pollutants), and pollen for a location. Omit date/hour for current conditions; set date (YYYY-MM-DD) for daily/full-day AQI; add hour (0-23) for hourly.',
    parameters: {
      type: 'object', properties: {
        location: { type: 'string', minLength: 1, description: WAYPOINT_DESC },
        capabilities: { type: 'array', items: { type: 'string', enum: ['WEATHER', 'AIR_QUALITY', 'POLLEN'] }, minItems: 1, maxItems: 3, uniqueItems: true },
        date: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$', description: 'Local date YYYY-MM-DD at location.' },
        hour: { type: 'integer', minimum: 0, maximum: 23, description: 'Local hour 0-23 at location; requires date.' },
        include_pollutant_concentration: { type: 'boolean' },
        language_code: { type: 'string', minLength: 2, description: 'BCP-47 language code; defaults to zh-TW.' },
      }, required: ['location'], additionalProperties: false,
    },
  },
] as const;

export type MapsToolRuntime = {
  definitions: typeof mapsDefinitions;
  execute(name: string, args: Record<string, unknown>): Promise<unknown>;
};

export function createMapsToolRuntime(config: MapsConfig): MapsToolRuntime {
  const timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  return {
    definitions: mapsDefinitions,
    async execute(name, args) {
      if (name === 'maps_search_places') return callMcp(config.apiKey, timeoutMs, 'search_places', buildSearchPlacesArgs(args));
      if (name === 'maps_compute_routes') return callMcp(config.apiKey, timeoutMs, 'compute_routes', buildComputeRoutesArgs(args));
      if (name === 'maps_search_along_route') return callMcp(config.apiKey, timeoutMs, 'search_along_route', buildSearchAlongRouteArgs(args));
      if (name === 'maps_resolve') {
        const built = buildResolveArgs(args);
        return callMcp(config.apiKey, timeoutMs, built.tool, built.params);
      }
      if (name === 'maps_environment') return callMcp(config.apiKey, timeoutMs, 'lookup_weather', buildEnvironmentArgs(args));
      throw new ToolUsageError(`Unknown maps tool: ${name}`);
    },
  };
}

function buildSearchPlacesArgs(args: Record<string, unknown>): Record<string, unknown> {
  checkAllowedKeys(args, ['text_query', 'latitude', 'longitude', 'radius_meters', 'language_code', 'region_code', 'page_size', 'include_extended_details']);
  const params: Record<string, unknown> = {
    textQuery: requiredText(args.text_query, 'text_query'),
    languageCode: optionalText(args.language_code, 'language_code') ?? DEFAULT_LANGUAGE,
  };
  const hasLat = args.latitude !== undefined;
  const hasLng = args.longitude !== undefined;
  if (hasLat !== hasLng) throw new ToolUsageError('latitude and longitude must be provided together');
  if (args.radius_meters !== undefined && !hasLat) throw new ToolUsageError('radius_meters requires latitude and longitude');
  if (hasLat && hasLng) {
    const circle: Record<string, unknown> = {
      center: { latitude: boundedNumber(args.latitude, 'latitude', -90, 90), longitude: boundedNumber(args.longitude, 'longitude', -180, 180) },
    };
    if (args.radius_meters !== undefined) circle.radiusMeters = boundedNumber(args.radius_meters, 'radius_meters', 1, 50_000);
    params.locationBias = { circle };
  }
  const region = optionalRegionCode(args.region_code);
  if (region) params.regionCode = region;
  if (args.page_size !== undefined) params.pageSize = boundedInt(args.page_size, 'page_size', 1, 10);
  if (args.include_extended_details !== undefined) params.includeExtendedDetails = requiredBool(args.include_extended_details, 'include_extended_details');
  return params;
}

function buildComputeRoutesArgs(args: Record<string, unknown>): Record<string, unknown> {
  checkAllowedKeys(args, ['origin', 'destination', 'intermediate_waypoints', 'travel_mode', 'departure_time', 'arrival_time', 'routing_preference', 'compute_alternative_routes']);
  const params: Record<string, unknown> = {
    origin: parseWaypoint(requiredText(args.origin, 'origin'), 'origin'),
    destination: parseWaypoint(requiredText(args.destination, 'destination'), 'destination'),
  };
  if (args.intermediate_waypoints !== undefined) {
    const stops = stringArray(args.intermediate_waypoints, 'intermediate_waypoints', 0, 25);
    if (stops.length) params.intermediateWaypoints = stops.map((stop, index) => parseWaypoint(stop, `intermediate_waypoints[${index}]`));
  }
  if (args.travel_mode !== undefined) params.travelMode = requiredEnum(args.travel_mode, 'travel_mode', ['DRIVE', 'WALK', 'TWO_WHEELER', 'BICYCLE', 'TRANSIT']);
  const departure = optionalText(args.departure_time, 'departure_time');
  const arrival = optionalText(args.arrival_time, 'arrival_time');
  if (departure && arrival) throw new ToolUsageError('Provide at most one of departure_time or arrival_time');
  if (departure) params.departureTime = departure;
  if (arrival) params.arrivalTime = arrival;
  if (args.routing_preference !== undefined) params.routingPreference = `ROUTING_PREFERENCE_${requiredEnum(args.routing_preference, 'routing_preference', ['TRAFFIC_UNAWARE', 'TRAFFIC_AWARE_OPTIMAL'])}`;
  if (args.compute_alternative_routes !== undefined) params.computeAlternativeRoutes = requiredBool(args.compute_alternative_routes, 'compute_alternative_routes');
  return params;
}

function buildSearchAlongRouteArgs(args: Record<string, unknown>): Record<string, unknown> {
  checkAllowedKeys(args, ['text_query', 'retrieval_token', 'origin', 'destination', 'travel_mode', 'routing_preference', 'include_extended_details', 'language_code', 'region_code']);
  const params: Record<string, unknown> = {
    textQuery: requiredText(args.text_query, 'text_query'),
    languageCode: optionalText(args.language_code, 'language_code') ?? DEFAULT_LANGUAGE,
  };
  const token = optionalText(args.retrieval_token, 'retrieval_token');
  const hasOrigin = args.origin !== undefined;
  const hasDest = args.destination !== undefined;
  if (token && (hasOrigin || hasDest)) throw new ToolUsageError('Provide either retrieval_token or origin/destination, not both');
  if (!token && (!hasOrigin || !hasDest)) throw new ToolUsageError('Provide either retrieval_token or both origin and destination');
  if (token) params.retrievalToken = token;
  else params.routeEndpoints = {
    origin: parseWaypoint(requiredText(args.origin, 'origin'), 'origin'),
    destination: parseWaypoint(requiredText(args.destination, 'destination'), 'destination'),
  };
  if (args.travel_mode !== undefined) params.travelMode = requiredEnum(args.travel_mode, 'travel_mode', ['DRIVE', 'WALK', 'BICYCLE']);
  if (args.routing_preference !== undefined) params.routingPreference = `ROUTING_PREFERENCE_${requiredEnum(args.routing_preference, 'routing_preference', ['TRAFFIC_UNAWARE', 'TRAFFIC_AWARE_OPTIMAL'])}`;
  if (args.include_extended_details !== undefined) params.includeExtendedDetails = requiredBool(args.include_extended_details, 'include_extended_details');
  const region = optionalRegionCode(args.region_code);
  if (region) params.regionCode = region;
  return params;
}

function buildResolveArgs(args: Record<string, unknown>): { tool: 'resolve_maps_urls' | 'resolve_names'; params: Record<string, unknown> } {
  checkAllowedKeys(args, ['urls', 'queries', 'region_code']);
  const hasUrls = args.urls !== undefined;
  const hasQueries = args.queries !== undefined;
  if (hasUrls === hasQueries) throw new ToolUsageError('Provide either urls or queries');
  if (hasUrls) {
    if (args.region_code !== undefined) throw new ToolUsageError('region_code is only supported with queries');
    return { tool: 'resolve_maps_urls', params: { urls: stringArray(args.urls, 'urls', 1, 20) } };
  }
  const params: Record<string, unknown> = { queries: stringArray(args.queries, 'queries', 1, 20).map(text => ({ text })) };
  const region = optionalRegionCode(args.region_code);
  if (region) params.regionCode = region;
  return { tool: 'resolve_names', params };
}

function buildEnvironmentArgs(args: Record<string, unknown>): Record<string, unknown> {
  checkAllowedKeys(args, ['location', 'capabilities', 'date', 'hour', 'include_pollutant_concentration', 'language_code']);
  const capabilities = args.capabilities === undefined
    ? ['WEATHER', 'AIR_QUALITY']
    : stringArray(args.capabilities, 'capabilities', 1, 3).map(item => requiredEnum(item, 'capabilities', ['WEATHER', 'AIR_QUALITY', 'POLLEN']));
  if (new Set(capabilities).size !== capabilities.length) throw new ToolUsageError('capabilities must contain unique values');
  const params: Record<string, unknown> = {
    location: parseWaypoint(requiredText(args.location, 'location'), 'location'),
    capabilities,
    languageCode: optionalText(args.language_code, 'language_code') ?? DEFAULT_LANGUAGE,
  };
  if (args.date !== undefined) params.date = parseDate(requiredText(args.date, 'date'));
  if (args.hour !== undefined) {
    if (args.date === undefined) throw new ToolUsageError('hour requires date');
    params.hour = boundedInt(args.hour, 'hour', 0, 23);
  }
  if (args.include_pollutant_concentration !== undefined) {
    const include = requiredBool(args.include_pollutant_concentration, 'include_pollutant_concentration');
    if (include) params.airQualityOptions = { includePollutantConcentration: true };
  }
  return params;
}

async function callMcp(apiKey: string, timeoutMs: number, toolName: string, toolArgs: Record<string, unknown>): Promise<unknown> {
  const signal = AbortSignal.timeout(timeoutMs);
  let response: Response;
  try {
    response = await fetch(MCP_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        'X-Goog-Api-Key': apiKey,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: toolName, arguments: toolArgs } }),
      signal,
      redirect: 'error',
    });
  } catch {
    throw new Error(`Google Maps: ${signal.aborted ? 'request timed out' : 'request failed'}`);
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new Error(`Google Maps: HTTP ${response.status}`);
  }
  let body: unknown;
  try {
    body = await readJsonResponse(response, RESPONSE_LIMIT, signal);
  } catch (error) {
    throw new Error(`Google Maps: ${signal.aborted ? 'request timed out' : error instanceof ResponseSizeLimitError ? 'response exceeds 1 MiB limit' : 'invalid or unreadable response'}`);
  }
  if (!isRecord(body)) throw new Error('Google Maps: invalid response');
  if (isRecord(body.error)) {
    const message = typeof body.error.message === 'string' && body.error.message.trim() ? body.error.message.trim() : 'RPC error';
    throw new Error(`Google Maps: ${message}`);
  }
  if (!isRecord(body.result)) throw new Error('Google Maps: missing result');
  const text = extractContentText(body.result.content);
  if (body.result.isError === true) throw new Error(`Google Maps: ${text || 'tool call failed'}`);
  if (body.result.structuredContent !== undefined) return body.result.structuredContent;
  if (!text) return body.result;
  try { return JSON.parse(text); }
  catch { return { text }; }
}

function extractContentText(content: unknown): string {
  if (!Array.isArray(content)) return '';
  return content
    .filter((item): item is Record<string, unknown> => isRecord(item) && item.type === 'text' && typeof item.text === 'string')
    .map(item => item.text as string)
    .join('\n')
    .trim();
}

function parseWaypoint(value: string, field: string): Record<string, unknown> {
  if (value.startsWith('place_id:')) {
    const placeId = value.slice('place_id:'.length).trim();
    if (!placeId) throw new ToolUsageError(`${field} place_id must be non-empty`);
    return { placeId };
  }
  const coords = /^(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)$/.exec(value);
  if (coords) {
    const latitude = Number(coords[1]);
    const longitude = Number(coords[2]);
    if (!Number.isFinite(latitude) || latitude < -90 || latitude > 90 || !Number.isFinite(longitude) || longitude < -180 || longitude > 180) {
      throw new ToolUsageError(`${field} coordinates out of range`);
    }
    return { latLng: { latitude, longitude } };
  }
  return { address: value };
}

function parseDate(value: string): { year: number; month: number; day: number } {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) throw new ToolUsageError('date must be YYYY-MM-DD');
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const parsed = new Date(Date.UTC(year, month - 1, day));
  if (parsed.getUTCFullYear() !== year || parsed.getUTCMonth() + 1 !== month || parsed.getUTCDate() !== day) {
    throw new ToolUsageError('date is not a valid calendar date');
  }
  return { year, month, day };
}

function checkAllowedKeys(args: Record<string, unknown>, allowed: readonly string[]): void {
  const unknown = Object.keys(args).find(key => !allowed.includes(key));
  if (unknown) throw new ToolUsageError(`Unexpected argument: ${unknown}`);
}

function requiredText(value: unknown, name: string): string {
  if (typeof value !== 'string' || !value.trim()) throw new ToolUsageError(`${name} must be a non-empty string`);
  return value.trim();
}

function optionalText(value: unknown, name: string): string | undefined {
  return value === undefined ? undefined : requiredText(value, name);
}

function optionalRegionCode(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !/^[A-Za-z]{2}$/.test(value)) throw new ToolUsageError('region_code must be a two-letter country code');
  return value.toUpperCase();
}

function boundedNumber(value: unknown, name: string, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) throw new ToolUsageError(`${name} must be a number from ${min} to ${max}`);
  return value;
}

function boundedInt(value: unknown, name: string, min: number, max: number): number {
  if (!Number.isSafeInteger(value) || (value as number) < min || (value as number) > max) throw new ToolUsageError(`${name} must be an integer from ${min} to ${max}`);
  return value as number;
}

function requiredBool(value: unknown, name: string): boolean {
  if (typeof value !== 'boolean') throw new ToolUsageError(`${name} must be a boolean`);
  return value;
}

function requiredEnum<const T extends readonly string[]>(value: unknown, name: string, allowed: T): T[number] {
  if (typeof value !== 'string' || !allowed.includes(value)) throw new ToolUsageError(`${name} must be one of: ${allowed.join(', ')}`);
  return value;
}

function stringArray(value: unknown, name: string, min: number, max: number): string[] {
  if (!Array.isArray(value) || value.length < min || value.length > max) throw new ToolUsageError(`${name} must be an array of ${min} to ${max} strings`);
  return value.map((item, index) => requiredText(item, `${name}[${index}]`));
}