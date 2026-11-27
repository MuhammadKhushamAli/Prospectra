import AsyncStorage from "@react-native-async-storage/async-storage";
import axios from "axios";

export interface CountryOption {
  name: string;
  code: string;
  flag: string;
}

const REST_COUNTRIES_ENDPOINT =
  "https://restcountries.com/v3.1/all?fields=name,cca2,flag";
const COUNTRIES_NOW_FALLBACK_ENDPOINT =
  "https://countriesnow.space/api/v0.1/countries/iso";
const STORAGE_CACHE_KEY = "@prospectra/world_countries_v1";

let cachedCountries: CountryOption[] | null = null;
let inFlightCountriesRequest: Promise<CountryOption[]> | null = null;

function isoCodeToFlagEmoji(code: string): string {
  const clean = code.trim().toUpperCase();
  if (!/^[A-Z]{2}$/.test(clean)) return "";
  const first = 0x1f1e6 + (clean.charCodeAt(0) - 65);
  const second = 0x1f1e6 + (clean.charCodeAt(1) - 65);
  return String.fromCodePoint(first, second);
}

function normalizeAndSortCountries(items: CountryOption[]): CountryOption[] {
  const byName = new Map<string, CountryOption>();
  for (const item of items) {
    const name = item.name?.trim();
    if (!name) continue;
    const key = name.toLowerCase();
    if (!byName.has(key)) {
      const code = (item.code || "").trim().toUpperCase();
      const flag = (item.flag || "").trim() || isoCodeToFlagEmoji(code);
      byName.set(key, { name, code, flag });
    }
  }
  return Array.from(byName.values()).sort((a, b) =>
    a.name.localeCompare(b.name, undefined, { sensitivity: "base" }),
  );
}

async function fetchFromRestCountriesApi(): Promise<CountryOption[]> {
  const { data } = await axios.get<any[]>(REST_COUNTRIES_ENDPOINT, {
    timeout: 12000,
    headers: { Accept: "application/json" },
  });

  if (!Array.isArray(data) || data.length === 0) {
    throw new Error("Empty country list returned from RestCountries API.");
  }

  const parsed: CountryOption[] = data
    .map((entry: any) => {
      const name =
        typeof entry?.name?.common === "string"
          ? entry.name.common.trim()
          : typeof entry?.name?.official === "string"
            ? entry.name.official.trim()
            : "";
      const code = typeof entry?.cca2 === "string" ? entry.cca2.trim().toUpperCase() : "";
      const flag = typeof entry?.flag === "string" ? entry.flag.trim() : "";
      return { name, code, flag };
    })
    .filter((c) => Boolean(c.name));

  return normalizeAndSortCountries(parsed);
}

async function fetchFromCountriesNowApi(): Promise<CountryOption[]> {
  const { data } = await axios.get<{ error?: boolean; data?: any[] }>(
    COUNTRIES_NOW_FALLBACK_ENDPOINT,
    {
      timeout: 12000,
      headers: { Accept: "application/json" },
    },
  );

  const list = Array.isArray(data?.data) ? data.data : [];
  if (list.length === 0) {
    throw new Error("Empty country list returned from CountriesNow API.");
  }

  const parsed: CountryOption[] = list
    .map((entry: any) => {
      const name = typeof entry?.name === "string" ? entry.name.trim() : "";
      const code = typeof entry?.Iso2 === "string" ? entry.Iso2.trim().toUpperCase() : "";
      return {
        name,
        code,
        flag: isoCodeToFlagEmoji(code),
      };
    })
    .filter((c) => Boolean(c.name));

  return normalizeAndSortCountries(parsed);
}

async function readStoredCountriesBackup(): Promise<CountryOption[] | null> {
  try {
    const raw = await AsyncStorage.getItem(STORAGE_CACHE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed) || parsed.length === 0) return null;
    return normalizeAndSortCountries(parsed);
  } catch {
    return null;
  }
}

async function writeStoredCountriesBackup(countries: CountryOption[]): Promise<void> {
  try {
    await AsyncStorage.setItem(STORAGE_CACHE_KEY, JSON.stringify(countries));
  } catch {
    // Non-fatal if local storage is unavailable
  }
}

async function fetchAllWorldCountriesFromNetwork(): Promise<CountryOption[]> {
  let primaryError: unknown = null;

  try {
    const primary = await fetchFromRestCountriesApi();
    if (primary.length > 0) {
      cachedCountries = primary;
      void writeStoredCountriesBackup(primary);
      return primary;
    }
  } catch (err) {
    primaryError = err;
  }

  try {
    const secondary = await fetchFromCountriesNowApi();
    if (secondary.length > 0) {
      cachedCountries = secondary;
      void writeStoredCountriesBackup(secondary);
      return secondary;
    }
  } catch {
    // Both live endpoints failed; try previously API-fetched cache if available
  }

  const stored = await readStoredCountriesBackup();
  if (stored && stored.length > 0) {
    cachedCountries = stored;
    return stored;
  }

  throw primaryError instanceof Error
    ? primaryError
    : new Error("Unable to fetch countries list. Please check your connection.");
}

/**
 * Synchronously returns the already-fetched world countries array (empty if still loading).
 */
export function getCachedCountries(): CountryOption[] {
  return cachedCountries ?? [];
}

/**
 * Fires a single deduplicated API call when the app opens to fetch all countries in the world.
 * Subsequent calls reuse the in-flight promise or in-memory cache so only one API call is made.
 */
export function preloadCountries(): Promise<CountryOption[]> {
  if (cachedCountries && cachedCountries.length > 0) {
    return Promise.resolve(cachedCountries);
  }
  if (inFlightCountriesRequest) {
    return inFlightCountriesRequest;
  }

  const request = fetchAllWorldCountriesFromNetwork().catch((err) => {
    inFlightCountriesRequest = null;
    throw err;
  });

  inFlightCountriesRequest = request;
  return request;
}

/**
 * Returns the dynamically fetched list of all countries in the world.
 * Reuses the app-open preload call unless forceRefresh is explicitly requested.
 */
export function getCountries(options?: {
  forceRefresh?: boolean;
}): Promise<CountryOption[]> {
  if (options?.forceRefresh) {
    cachedCountries = null;
    inFlightCountriesRequest = null;
  }
  return preloadCountries();
}
