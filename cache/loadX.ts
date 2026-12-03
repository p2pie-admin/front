import { initCMSFetcher, initParserFetcher } from "../services/fetchers";
import {
  TextBoxQuery,
  MainTextsQuery,
  dirsTextQuery,
  articleCodesQuery,
  // blogQuery,
  articleQuery,
  selectorQuery,
  exchangerQuery,
  exchangersQuery,
  citiesQuery,
  massDirTextIdsQuery,
  massDirTextQuery,
  blogQuery,
  FAQbyCategoryCodeQuery,
  FAQsQuery,
  allReviewsQuery,
  HOME_REVIEW_SOURCES,
} from "../services/queries";
import { getPmsFromSelector } from "./helper";
import { cachedFetch } from "./cache";
import { ICity, IDirText } from "../types/exchange";
import {
  exchangerNameToSlug,
  exchangerSlugToName,
} from "../components/exchangers/helper";
import { IArticle } from "../types/pages";
import { IExchanger, IExchangerPreview } from "../types/exchanger";
import { IMassDirTextId, IMassDirText, IMassRate } from "../types/mass";
import { IFaqCategory } from "../types/faq";
import { IExchangerReview } from "../types/exchanger";
import {
  p2pMakerQuery,
  p2pMakersQuery,
  p2pMakerTopParametersQuery,
  p2pOfferTopParametersQuery,
  testReviewQuery,
  p2pLevelsQuery,
  p2pAdsQuery,
} from "../services/p2p";
import {
  IMaker,
  IMakerPreview,
  IP2PAd,
  IP2PLevel,
  IP2PTopParameter,
  IP2PTopParameterType,
} from "../types/p2p";
import { requestStrapiAsService } from "../services/server/strapiClient";
import normalize from "../services/normalizer";
//import { p2pMakerQuery } from "../pages/p2p/queries";
import { Locale } from "../services/i18n";

// Locale of CMS content that is not translated (text boxes, direction texts, articles): always ru.
const locale = "ru";
const normalizeDirTextSection = (value?: string | null) =>
  (value || "").trim().toLowerCase();

const cmsFetcher = initCMSFetcher();
const parserFetcher = initParserFetcher();
const diagEnabled =
  process.env.DEBUG_EXCHANGER_MAP === "true" ||
  process.env.DEBUG_EXCHANGER_MAP === "1";

const diagLog = (scope: string, payload: Record<string, any>) => {
  if (!diagEnabled) return;
  console.log(`[diag:${scope}]`, payload);
};

const queryLabel = (query: string) => {
  const normalized = String(query || "").replace(/\s+/g, " ").trim();
  const namedMatch = normalized.match(/\b(query|mutation)\s+([A-Za-z0-9_]+)/);
  if (namedMatch?.[2]) return namedMatch[2];
  if (normalized.includes("parserSetting")) return "citiesQuery";
  if (normalized.includes("exchangers(") && normalized.includes("offices"))
    return "exchangersQuery";
  if (normalized.includes("exchangers(")) return "exchangerQuery";
  return normalized.slice(0, 60);
};

const summarizeResult = (value: any) => {
  if (Array.isArray(value)) return { kind: "array", length: value.length };
  if (value && typeof value === "object") {
    return {
      kind: "object",
      keys: Object.keys(value).slice(0, 12),
    };
  }
  return { kind: typeof value, value };
};

const unwrapGraphqlResult = (data: any) => {
  if (
    typeof data === "object" &&
    data !== null &&
    !Array.isArray(data) &&
    Object.keys(data).length === 1
  ) {
    return data[Object.keys(data)[0]];
  }
  return data;
};

const fetchCMSWithServiceFallback = async (
  query: string,
  variables?: Record<string, any>,
) => {
  const label = queryLabel(query);
  try {
    const raw = await requestStrapiAsService<any>(query, variables);
    const result = unwrapGraphqlResult(normalize(raw));
    diagLog("cms.service", {
      query: label,
      via: "service-auth",
      variablesKeys: Object.keys(variables || {}),
      result: summarizeResult(result),
    });
    return result;
  } catch (error) {
    console.warn("[diag:cms.service] primary failed, falling back to cmsFetcher", {
      query: label,
      message: (error as any)?.message || String(error),
      variablesKeys: Object.keys(variables || {}),
    });
    const fallback = await cmsFetcher(query, variables);
    diagLog("cms.fallback", {
      query: label,
      via: "public/internal-cmsFetcher",
      variablesKeys: Object.keys(variables || {}),
      result: summarizeResult(fallback),
    });
    return fallback;
  }
};

export const TTL = {
  instant: 60 * 2,
  fast: 60 * 10,
  slow: 60 * 60,
  slowest: 60, // временно делаем быстрым
  never: -1,
};

export const loadRootText = () =>
  cachedFetch(`root_text_${locale}`, TTL.slow, async () => {
    const res = (await cmsFetcher(TextBoxQuery, {
      locale,
      key: "root",
    })) as IDirText[];
    return res?.[0] || null;
  });

// main-text is a Strapi-i18n type: English entries when they exist, Russian otherwise.
export const loadMainTexts = (locale: Locale = "ru") =>
  cachedFetch(`main_texts_${locale}`, TTL.slow, async () => {
    const res = await cmsFetcher(MainTextsQuery, { locale });
    if (locale === "ru" || (Array.isArray(res) && res.length)) return res;
    return cmsFetcher(MainTextsQuery, { locale: "ru" });
  });

export const loadParserExchangers = () =>
  cachedFetch("exchangers", TTL.fast, () => parserFetcher("exchangers"));

export const loadArticleCodes = () =>
  cachedFetch("articleCodes", TTL.slow, async () => {
    const res = await cmsFetcher(articleCodesQuery);
    if (!Array.isArray(res)) return [];
    return res.map((a: any) => a.code) as string[];
  });

// export const loadBlog = async (locale: "en" | "ru") =>
//   cachedFetch(`articles_${locale}`, TTL.slow, async () => {
//     const articles = (await cmsFetcher(blogQuery, { locale }))
//       ?.articles as IArticle[];

//     await Promise.all(
//       // вызываем в getStaticPaths чтобы потом подхватить кэш из getStaticProps
//       articles.map((a) =>
//         redis.set(
//           `article_${a.code.toLowerCase()}_${locale}`,
//           { data: a, updatedAt: Date.now() } // SWR format
//         )
//       )
//     );

//     return articles;
//   });

export const loadArticle = (code: string) =>
  cachedFetch(`article_${code.toLowerCase()}_${locale}`, TTL.slow, async () => {
    const res = await cmsFetcher(articleQuery, { code, locale });
    return (res?.[0] || null) as IArticle | null;
  }, { goneOnNull: true });

export const loadPossibleDirs = () =>
  cachedFetch(
    "dirs",
    TTL.fast,
    async () => {
      const dirs = (await parserFetcher("dirs")) as
        | Record<string, number>
        | null; // {"BTC_USDTTRC20": 119, "BTC_ETH": 34, ...}

      // The server answers {} for a minute while the parser reloads. Never cache that: throwing keeps
      // the previous (stale) value in Redis and makes getStaticProps fail soft instead of baking
      // notFound into every direction page (incident 2026-10-14: 404s cached until restart).
      if (!dirs || !Object.keys(dirs).length) throw new Error("dirs: empty answer from server");
      return dirs;
    },
    {
      // A list that shrank by more than 20 % is a partial answer caught mid-reload (2026-10-16:
      // two directions were 404 for 12 min with the server healthy). Keep the previous list.
      accept: (dirs, prev) =>
        !prev || Object.keys(dirs).length >= 0.8 * Object.keys(prev).length,
    },
  );

export const limitedPossibleDirs = (
  dirs: Record<string, number> | null | undefined,
  strength: "low" | "middle" | "high",
): string[] => {
  if (!dirs || typeof dirs !== "object") return [];
  const limit =
    strength == "low"
      ? 2
      : strength == "middle"
        ? process.env.NEXT_PUBLIC_RATES_MIN || 5
        : process.env.NEXT_PUBLIC_RATES_RENDER_MIN || 10;
  return Object.entries(dirs)
    .filter(([dir, rates]) => rates >= +limit)
    .map((v) => v[0]);
};

export const loadPms = async () => {
  // Never cache an empty list: `[]` used to be stored for TTL.slow (1 h) whenever the CMS failed,
  // and every direction page became notFound for that hour. Throwing keeps the previous value in
  // Redis (stale refresh) or makes getStaticProps fail soft with a 2-minute 404 (no cache yet).
  const pms = await cachedFetch("pms_v2", TTL.slow, async () => {
    const selector = await cmsFetcher(selectorQuery);
    if (!selector) {
      throw new Error("pms: selector is undefined - check selectorQuery and the CMS");
    }
    const result = getPmsFromSelector(selector);
    if (!result.length) throw new Error("pms: selector has no payment methods");
    return result;
  });
  return pms;
};

export const loadExchanger = (slug: string) =>
  cachedFetch(`exchanger_${slug}`, TTL.fast, async () => {
    const name = exchangerSlugToName(slug);
    diagLog("loadExchanger.start", { slug, name });
    const res = await fetchCMSWithServiceFallback(exchangerQuery, { name });
    const exchanger = (res?.[0] as IExchanger) || null;
    if (!exchanger) {
      console.warn("[diag:loadExchanger.miss]", { slug, name, result: summarizeResult(res) });
    } else {
      diagLog("loadExchanger.hit", {
        slug,
        name,
        exchangerName: exchanger.name,
        displayName: exchanger.display_name,
        status: exchanger.status,
      });
    }
    return exchanger;
  }, { goneOnNull: true });

// Brand URLs that have no record of their own. People search «exway обменник» and land on /exchangers/exway, while
// the record is named after the domain (`exway-io`); GSC showed 515 impressions for that 404 (2026-11). Resolves a
// missing slug to the one listed exchanger it clearly means, or null:
//   same letters, other separators   pocketexchange / pocket_exchange -> pocket-exchange
//   brand without the domain zone    exway -> exway-io, thegrail -> thegrail-exchange
//   domain zone that the record lacks bitcash-io -> bitcash
// Ambiguous matches (two candidates) resolve to nothing: a wrong redirect is worse than a 404.
const DOMAIN_ZONES = new Set(
  "com net org ru su io cc pro one me pw top by biz co is bz ws in to eu uk kz ua exchange money cash online site info app xyz vip club live moscow trade finance".split(
    " ",
  ),
);
export const resolveExchangerAlias = async (slug: string): Promise<string | null> => {
  const wanted = String(slug || "").trim().toLowerCase();
  const letters = (v: string) => v.replace(/[^a-z0-9]/g, "");
  if (letters(wanted).length < 3) return null;
  const list = await loadExchangers();
  if (!Array.isArray(list)) return null;
  const slugs = Array.from(
    new Set(list.map((e) => exchangerNameToSlug(e?.name || "")).filter(Boolean)),
  );
  if (slugs.includes(wanted)) return null;
  const zoneOf = (v: string) => {
    const i = v.lastIndexOf("-");
    return i > 0 && DOMAIN_ZONES.has(v.slice(i + 1)) ? v.slice(0, i) : null;
  };
  const hits = slugs.filter(
    (candidate) =>
      letters(candidate) === letters(wanted) ||
      zoneOf(candidate) === wanted ||
      zoneOf(wanted) === candidate,
  );
  return hits.length === 1 ? hits[0] : null;
};

export const loadExchangers = async () => {
  const [cmsExchangers] = (await Promise.all([
    cachedFetch("cms_exchangers", TTL.fast, () =>
      fetchCMSWithServiceFallback(exchangersQuery),
    ),
  ])) as IExchangerPreview[][];
  if (!Array.isArray(cmsExchangers)) {
    console.warn("[diag:loadExchangers.bad-shape]", {
      result: summarizeResult(cmsExchangers),
    });
  } else {
    diagLog("loadExchangers.ok", {
      count: cmsExchangers.length,
      first: cmsExchangers.slice(0, 5).map((e) => e?.name),
    });
  }
  return cmsExchangers;
};

export const loadBlog = async () => {
  const articles = await cachedFetch("articles", TTL.fast, () =>
    cmsFetcher(blogQuery),
  );
  return articles;
};

//const merged = mergeExchangers(cmsExchangers, parserExchangers);

// Promise.all(
//   // вызываем в getStaticPaths чтобы потом подхватить кэш из getStaticProps
//   cmsExchangers.map((ex) => {
//     const slug = exchangerNameToSlug(ex.name);
//     return redis.set(`exchanger_${slug}`, {
//       data: ex,
//       updatedAt: Date.now(),
//     });
//   })
// );

export const loadCities = () =>
  cachedFetch("cities", TTL.slow, async () => {
    const res = await fetchCMSWithServiceFallback(citiesQuery);

    const cities = (Array.isArray(res) ? res : res?.cities || []) as ICity[];
    if (!Array.isArray(cities) || !cities.length) {
      console.warn("[diag:loadCities.empty]", {
        result: summarizeResult(res),
      });
    } else {
      diagLog("loadCities.ok", {
        count: cities.length,
        sample: cities.slice(0, 5).map((c) => c?.en_name),
      });
    }

    return cities;
  });

export const loadPopular = () =>
  cachedFetch("popular", TTL.instant, async () => {
    const res = await parserFetcher("top");
    return res || [];
  });

export const loadCustomDirText = (slug: string) =>
  cachedFetch(`custom_dir_text_${slug}`, TTL.instant, async () => {
    const res = await cmsFetcher(TextBoxQuery, { locale, key: slug });
    return res?.[0] as IDirText;
  }, { goneOnNull: true });

// FAQ entities carry en_* fields; the loader puts the right language into the usual fields
// (question/response/description), falling back to Russian when the English text is empty.
const localizeFaqCategory = (category: any, locale: Locale): IFaqCategory => {
  if (!category || locale !== "en") return category;
  return {
    ...category,
    description: category.en_description || category.description,
    x_faqs: Array.isArray(category.x_faqs)
      ? category.x_faqs.map((f: any) => ({
          ...f,
          question: f?.en_question || f?.question,
          response: f?.en_response || f?.response,
        }))
      : category.x_faqs,
  };
};

export const loadFAQs = (locale: Locale = "ru") =>
  cachedFetch(`faqs_v2_${locale}`, TTL.slow, async () => {
    const res = (await cmsFetcher(FAQsQuery)) as IFaqCategory[] | null;
    return (res || []).map((c) => localizeFaqCategory(c, locale));
  });

export const loadFAQbyCategoryCode = (code: string, locale: Locale = "ru") =>
  cachedFetch(`faq_v2_${code.toLowerCase()}_${locale}`, TTL.slow, async () => {
    const res = (await cmsFetcher(FAQbyCategoryCodeQuery, {
      code,
    })) as IFaqCategory[] | null;
    return res?.[0] ? localizeFaqCategory(res[0], locale) : null;
  });

export const loadAllReviews = () =>
  cachedFetch(`home_reviews_v3_${locale}`, TTL.fast, async () => {
    const res = (await cmsFetcher(allReviewsQuery, {
      locale,
    })) as Record<string, any> | null;

    if (!res) return [];
    // One aliased list per platform (see allReviewsQuery): flatten, newest first.
    const merged: IExchangerReview[] = HOME_REVIEW_SOURCES.flatMap(
      ([alias]) => {
        // cmsFetcher normalizes Strapi's data/attributes; keep the raw shape working too.
        const list = Array.isArray(res?.[alias]) ? res[alias] : res?.[alias]?.data || [];
        return list.map((item: any) =>
          item?.attributes
            ? { id: item?.id?.toString?.() ?? "", ...item.attributes }
            : { ...item, id: item?.id?.toString?.() ?? "" },
        );
      },
    );
    const when = (r: IExchangerReview) =>
      Date.parse(r.review_date || r.updatedAt || "") || 0;
    // Round-robin by platform (newest first inside each round) so the carousel visibly mixes sources
    // instead of opening with six BestChange cards in a row.
    const groups = new Map<string, IExchangerReview[]>();
    merged
      .sort((a, b) => when(b) - when(a))
      .forEach((r) => {
        const k = r.source || "p2pie";
        groups.set(k, [...(groups.get(k) || []), r]);
      });
    const out: IExchangerReview[] = [];
    for (let round = 0; out.length < merged.length; round++) {
      const batch = [...groups.values()]
        .map((g) => g[round])
        .filter(Boolean)
        .sort((a, b) => when(b) - when(a));
      out.push(...batch);
    }
    return out;
  });

// export const loadDirsTexts = (locale: "en" | "ru") =>
//   cachedFetch(
//     `dirsTexts_${locale}`,
//     TTL.slow,
//     () => cmsFetcher(dirsTextQuery, { locale }) as Promise<IDirText[]>
//   );
export const preloadDirTexts = () => {};

export const loadDirText = (sectionGive: string, sectionGet: string) => {
  const normalizedGive = normalizeDirTextSection(sectionGive);
  const normalizedGet = normalizeDirTextSection(sectionGet);

  return cachedFetch(
    `dirText_${locale}_${normalizedGive}_${normalizedGet}`,
    TTL.slow,
    async () => {
      const res = (await cmsFetcher(dirsTextQuery, {
        locale,
        sectionGive: normalizedGive,
        sectionGet: normalizedGet,
      })) as IDirText[] | null;

      if (!Array.isArray(res) || !res.length) return null;

      return (
        res.find(
          (item) =>
            normalizeDirTextSection(item?.section_give) === normalizedGive &&
            normalizeDirTextSection(item?.section_get) === normalizedGet,
        ) || null
      );
    },
  ) as Promise<IDirText | null>;
};

export const loadMassDirTextIds = ({ isSell }: { isSell: boolean }) =>
  cachedFetch(
    `massDirTexts_${locale}_${isSell ? "sell" : "buy"}`,
    TTL.slow,
    async () => {
      const massDirTextIds = (await cmsFetcher(massDirTextIdsQuery, {
        isSell,
      })) as IMassDirTextId[];
      return massDirTextIds || [];
    },
  );

export const loadMassDirText = ({
  massDirTextId,
  isSell,
}: {
  massDirTextId: IMassDirTextId;
  isSell: boolean;
}) =>
  cachedFetch(
    `${locale}_${isSell ? "sell" : "buy"}_${massDirTextId.code}_${
      massDirTextId.currency.code
    }`,
    TTL.slow,
    async () => {
      const result = (await cmsFetcher(massDirTextQuery, {
        locale,
        ...massDirTextId,
        currencyCode: massDirTextId.currency.code,
      })) as IMassDirText[] | null;
      const massDirText = (result?.[0] as IMassDirText) || null;
      return massDirText;
    },
  );

export const loadMassRates = ({
  currencyCode,
  code,
  isSell,
}: {
  currencyCode: string;
  code: string;
  isSell: boolean;
}) =>
  parserFetcher(
    `crypto=${code.toLowerCase()}/${currencyCode.toLowerCase()}/${
      isSell ? "give" : "get"
    }`,
  ) as Promise<IMassRate[]>;

// Makers are found by their public slug; Strapi no longer serves makers to the public role.
export const loadP2PMaker = (slug: string) =>
  cachedFetch(`p2p_maker_v4_${slug.toLowerCase()}`, TTL.fast, async () => {
    if (!slug) return null;
    const res = await fetchCMSWithServiceFallback(p2pMakerQuery, { slug });
    if (Array.isArray(res)) return (res[0] as IMaker) || null;
    return (res as IMaker) || null;
  }, { goneOnNull: true });

export const loadAllP2PMakers = () =>
  cachedFetch(`p2p_makers_v4`, TTL.fast, async () => {
    const res = await fetchCMSWithServiceFallback(p2pMakersQuery);
    if (!res) return null;
    if (Array.isArray(res)) return res as IMakerPreview[];
    return [res as IMakerPreview];
  });

export const loadTestReview = () =>
  cachedFetch(`test_review`, TTL.fast, async () => {
    const res = await cmsFetcher(testReviewQuery);
    if (!res) return [];
    if (Array.isArray(res)) return res as IExchangerReview[];
    if (Array.isArray((res as any).reviews))
      return (res as any).reviews as IExchangerReview[];
    if (Array.isArray((res as any)?.reviews?.data)) {
      return (res as any).reviews.data.map((item: any) => ({
        id: item?.id?.toString?.() ?? "",
        ...item?.attributes,
      }));
    }
    return [];
  });

// RU/EN names of the cities in makers' offers (lowercase English codes like "tbilisi") from the geo-city table.
const geoCityNamesQuery = `
  query GeoCityNames($or: [GeoCityFiltersInput]) {
    geoCities(filters: { or: $or }, sort: ["population:desc"], pagination: { limit: 200 }) {
      data {
        attributes {
          ru_name
          en_name
          lat
          lng
        }
      }
    }
  }
`;

export type IGeoCityName = { ru_name: string; en_name: string; lat?: number | null; lng?: number | null };

export const loadGeoCityNames = (keys: string[]) =>
  cachedFetch(`geo_city_names_v2_${keys.slice().sort().join("_")}`, TTL.slow, async () => {
    if (!keys.length) return [];
    const res: any = await cmsFetcher(geoCityNamesQuery, {
      or: keys.map((key) => ({ en_name: { containsi: key } })),
    });
    const raw = res?.geoCities?.data ?? res?.geoCities ?? res?.data ?? res;
    if (!Array.isArray(raw)) return [];
    return raw
      .map((item: any) => item?.attributes ?? item)
      .filter((c: any) => c?.en_name && c?.ru_name) as IGeoCityName[];
  }) as Promise<IGeoCityName[]>;

export const loadP2PLevels = () =>
  cachedFetch(`p2p_levels`, TTL.slow, async () => {
    const res = await cmsFetcher(p2pLevelsQuery);
    if (!res) return [];
    if (Array.isArray(res)) return res as IP2PLevel[];
    return [res as IP2PLevel];
  }) as Promise<IP2PLevel[]>;

export const loadP2PAds = () =>
  cachedFetch(`p2p_ads`, TTL.slow, async () => {
    const res = await cmsFetcher(p2pAdsQuery);
    if (!res) return [];
    if (Array.isArray(res)) return res as IP2PAd[];
    return [res as IP2PAd];
  }) as Promise<IP2PAd[]>;

export const loadP2PTopParameters = (type: IP2PTopParameterType) =>
  cachedFetch(`p2p_top_parameters_${type}`, TTL.slow, async () => {
    const query =
      type === "p2p_maker" ? p2pMakerTopParametersQuery : p2pOfferTopParametersQuery;
    const res = await fetchCMSWithServiceFallback(query);
    if (!res) return [];
    if (Array.isArray(res)) return res as IP2PTopParameter[];
    return [res as IP2PTopParameter];
  }) as Promise<IP2PTopParameter[]>;
