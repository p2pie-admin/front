// certain maker page ad
import { Center } from "@chakra-ui/react";
import MakerPage from "../../components/p2p/maker";
import Loader from "../../components/shared/Loader";
import { addHeadersToSearchIndex, addPathsToSitemap } from "../../cache/cache";
import { upstreamFailureCount } from "../../cache/memoryCache";
import {
  loadAllP2PMakers,
  loadFAQbyCategoryCode,
  loadGeoCityNames,
  loadP2PMaker,
  loadP2PTopParameters,
  loadPms,
  TTL,
} from "../../cache/loadX";
import { localeOf, tr } from "../../services/i18n";
import { ISEO } from "../../types/general";
import { IFaqCategory } from "../../types/faq";
import { IFullOffer, IMaker, IMakerPreview, IP2PTopParameter } from "../../types/p2p";
import { IPm } from "../../types/selector";
import { filterAllowedOffers } from "../../services/p2pSanctions";
import {
  cityKey,
  getMakerCityKeys,
  getMakerDisplayName,
  getMakerSlug,
} from "../../components/p2p/makers/helper";
import { MapCity } from "../../components/p2p/maker/MakerMap";

const selectTopParametersByIds = (
  linked: Array<{ id?: string | number | null } | null | undefined> | null | undefined,
  all: IP2PTopParameter[] | null | undefined,
) => {
  if (!Array.isArray(linked) || !Array.isArray(all) || !all.length) return [];

  const byId = new Map<string, IP2PTopParameter>(
    all.filter((param) => Boolean(param?.id)).map((param) => [String(param.id), param]),
  );
  const selected: IP2PTopParameter[] = [];
  const seen = new Set<string>();

  linked.forEach((param) => {
    const id = param?.id ? String(param.id) : "";
    if (!id || seen.has(id)) return;
    const full = byId.get(id);
    if (!full) return;
    selected.push(full);
    seen.add(id);
  });

  return selected;
};

type PageProps = {
  maker: IMaker | null;
  seo: ISEO;
  pms: IPm[] | null;
  faqCategory: IFaqCategory | null;
  mapCity?: MapCity | null;
};

export default function P2PMakerPage({
  maker,
  seo,
  pms,
  faqCategory,
  mapCity,
}: PageProps) {
  if (!maker) {
    return (
      <Center
        w="100%"
        h="100%"
        justifyContent="center"
        alignItems="center"
        minW="100"
        minH="100"
      >
        <Loader size="xl" />
      </Center>
    );
  }

  return (
    <MakerPage maker={maker} seo={seo} pms={pms} faqCategory={faqCategory} mapCity={mapCity || null} />
  );
}

export async function getStaticProps(ctx: { params: { slug: string }; locale?: string }) {
  const { params } = ctx;
  const locale = localeOf(ctx);
  try {
    const { slug } = params;
    const failuresBefore = upstreamFailureCount();
    const [maker, pms, faqCategory, makerTopParameters, offerTopParameters] =
      await Promise.all([
        loadP2PMaker(slug),
        loadPms(),
        loadFAQbyCategoryCode("p2p_maker", locale),
        loadP2PTopParameters("p2p_maker"),
        loadP2PTopParameters("p2p_offer"),
      ]);

    // The loader answers `null` when Strapi times out. «No maker» during an upstream failure is not a 404:
    // throw, so ISR keeps the last good page (same guard as pages/exchangers/[slug]).
    if (!maker && upstreamFailureCount() !== failuresBefore) {
      throw new Error(`maker lookup failed upstream (${slug}), keeping the last good page`);
    }

    if (!maker) {
      console.log(`❌ P2P maker failed to load: ${slug}`);
      return { notFound: true, revalidate: TTL.fast };
    }

    let makerWithFullOffers: IMaker = {
      ...maker,
      top_parameters: selectTopParametersByIds(maker.top_parameters, makerTopParameters),
      offers: Array.isArray(maker.offers)
        ? filterAllowedOffers(maker.offers, pms).map((offer) => ({
            ...offer,
            top_parameters: selectTopParametersByIds(
              offer?.top_parameters,
              offerTopParameters,
            ),
          }))
        : maker.offers,
    };

    // ai_data of site reviews holds moderation output: only deal-review stars and the chain summary go to the page.
    if (Array.isArray(makerWithFullOffers.reviews)) {
      const when = (r: { review_date?: string | null; updatedAt?: string | null }) => Date.parse(r.review_date || r.updatedAt || "") || 0;
      makerWithFullOffers = {
        ...makerWithFullOffers,
        reviews: makerWithFullOffers.reviews
          .map((r) => {
            const data = (r as { source?: string | null; ai_data?: { stars?: number; chain?: unknown } | null });
            const ai_data = data.source === "p2p_deal" && data.ai_data ? { stars: data.ai_data.stars ?? null, chain: data.ai_data.chain ?? null } : null;
            return { ...r, ai_data };
          })
          .sort((a, b) => when(b) - when(a)),
      };
    }

    if (Array.isArray(makerWithFullOffers.offers) && Array.isArray(pms)) {
      const pmsByCode = new Map<string, IPm>();
      pms.forEach((pm) => {
        if (pm?.code) {
          pmsByCode.set(pm.code.toUpperCase(), pm);
        }
      });

      const fullOffers = makerWithFullOffers.offers.map((offer) => {
        const [giveCode, getCode] = offer.dir.split("_");
        const givePm = pmsByCode.get((giveCode || "").toUpperCase());
        const getPm = pmsByCode.get((getCode || "").toUpperCase());
        // getStaticProps cannot serialize undefined: omit methods missing from the selector.
        return { ...offer, ...(givePm ? { givePm } : {}), ...(getPm ? { getPm } : {}) };
      });
      makerWithFullOffers = { ...makerWithFullOffers, offers: fullOffers };
    }

    // No saved point on the map: center it on the first city of the maker's offers.
    let mapCity: MapCity | null = null;
    const offerCity = maker.coordinates ? "" : getMakerCityKeys(makerWithFullOffers)[0] || "";
    if (offerCity) {
      const geo = await loadGeoCityNames([offerCity]).catch(() => []);
      const city = (geo || []).find((c) => cityKey(c.en_name) === offerCity);
      if (city && Number.isFinite(city.lat) && Number.isFinite(city.lng)) {
        mapCity = { lat: Number(city.lat), lng: Number(city.lng), ru_name: city.ru_name, en_name: city.en_name };
      }
    }

    const displayName = getMakerDisplayName(makerWithFullOffers);
    const title = tr(locale, `P2P мейкер ${displayName}`, `P2P maker ${displayName}`);
    const description = tr(locale, `${displayName}: карточка P2P мейкера`, `${displayName}: P2P maker profile`);

    const offersCount = Array.isArray(makerWithFullOffers.offers)
      ? makerWithFullOffers.offers.length
      : 0;
    const seo: ISEO = {
      title,
      description,
      canonicalSlug: `p2p/${slug}`,
      updatedAt: maker.createdAt || new Date().toISOString(),
      // A profile without offers is a thin page: keep it reachable, keep it out of the index.
      noindex: offersCount === 0,
    };

    // The shared search index is Russian only.
    if (locale === "ru") await addHeadersToSearchIndex({
      slug: `p2p/${slug}`,
      header: `P2P мейкер ${displayName}`,
      wordsToSearchFrom: displayName,
    });

    return {
      props: {
        maker: makerWithFullOffers,
        seo,
        pms: pms || null,
        faqCategory: faqCategory || null,
        mapCity,
      },
      // Offers change often (follow-market re-pricing), keep the page fresh.
      revalidate: TTL.fast,
    };
  } catch (error) {
    // Never cache an empty shell (it used to stay for an hour as a 200 page with a spinner instead of the maker):
    // a thrown error makes ISR keep the last good page, and a page that was never generated answers 500.
    console.error("🚨 [getStaticProps] p2p maker failed:", params?.slug, error);
    throw error;
  }
}

export async function getStaticPaths() {
  try {
    const makers = (await loadAllP2PMakers()) as IMakerPreview[] | null;
    if (!makers || !Array.isArray(makers)) {
      console.warn("⚠️ No P2P makers found, returning empty paths");
      return {
        paths: [],
        // Never lock the route: a failed maker list at build time must not 404 every maker page.
        fallback: "blocking",
      };
    }

    const paths = makers
      .map((maker) => getMakerSlug(maker))
      .filter((slug) => Boolean(slug))
      .map((slug) => ({ params: { slug } }));

    const prerenderLimit = process.env.NEXT_PUBLIC_PRERENDER_LIMIT
      ? Number(process.env.NEXT_PUBLIC_PRERENDER_LIMIT)
      : 5000;

    const slicedPaths = paths.slice(0, prerenderLimit);
    await addPathsToSitemap(paths, { basePath: "p2p" });

    return {
      paths: slicedPaths,
      fallback: "blocking",
    };
  } catch (error) {
    return {
      paths: [],
      fallback: "blocking",
    };
  }
}
