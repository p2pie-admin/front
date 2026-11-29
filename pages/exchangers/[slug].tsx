import { Center } from "@chakra-ui/react";

import Exchanger from "../../components/exchangers/exchanger";
import Loader from "../../components/shared/Loader";
import {
  exchangerSlugToName,
  addExchangerCrossLinking,
  exchangerNameToSlug,
} from "../../components/exchangers/helper";
import { capitalize } from "../../components/main/side/selector/section/PmGroup/helper";
import { nullSeo } from "../../components/shared/UniversalSeo";

import {
  IExchanger,
  IExchangerPreview,
  IParserExchanger,
  IExchangerReview,
} from "../../types/exchanger";
import { ISEO } from "../../types/general";
import { IPm } from "../../types/selector";
import {
  loadArticleCodes,
  loadExchanger,
  resolveExchangerAlias,
  loadExchangers,
  loadPms,
  TTL,
} from "../../cache/loadX";
import { addHeadersToSearchIndex, addPathsToSitemap } from "../../cache/cache";
import { upstreamFailureCount } from "../../cache/memoryCache";
import { maskReviewList } from "../../services/maskIP";
import { initParserFetcher } from "../../services/fetchers";
import { IExternalReviews, loadExternalReviews } from "../../services/competitors";
import { fetchExchangerReviewCounts, fetchExchangerReviews, ReviewCounts } from "../../services/exchangerReviews";
import { localeOf, tr } from "../../services/i18n";
import { IRatingDetails, isTrustLevel, reviewsText, TRUST_LEVELS, trustLabel } from "../../components/shared/trust";
import {
  IExchangerUptime,
  prepareUptime,
} from "../../components/exchangers/exchanger/Uptime";

const UPTIME_DAYS = 30;

const diagEnabled =
  process.env.DEBUG_EXCHANGER_MAP === "true" ||
  process.env.DEBUG_EXCHANGER_MAP === "1";
const diagLog = (scope: string, payload: Record<string, any>) => {
  if (!diagEnabled) return;
  console.log(`[diag:${scope}]`, payload);
};

const maskExchangerReviewIPs = <
  T extends { reviews?: IExchangerReview[] | null }
>(
  exchanger: T | null
): T | null => {
  if (!exchanger || !Array.isArray(exchanger.reviews)) return exchanger;
  return {
    ...exchanger,
    reviews: maskReviewList(exchanger.reviews),
  } as T;
};

export default function ExchangerPage({
  exchanger,
  seo,
  uptime,
  externalReviews,
  initialReviews,
  reviewsTotal,
  reviewCounts,
}: {
  exchanger: IExchanger | null;
  seo: ISEO;
  uptime?: IExchangerUptime | null;
  externalReviews?: IExternalReviews | null;
  initialReviews?: IExchangerReview[] | null;
  reviewsTotal?: number | null;
  reviewCounts?: ReviewCounts | null;
}) {
  if (!exchanger) {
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
    <Exchanger
      exchanger={exchanger}
      seo={seo}
      uptime={uptime}
      externalReviews={externalReviews}
      initialReviews={initialReviews}
      reviewsTotal={reviewsTotal}
      reviewCounts={reviewCounts}
    />
  );
}

// Single-locale getStaticProps
export async function getStaticProps(ctx: { params: { slug: string }; locale?: string }) {
  const { params } = ctx;
  const locale = localeOf(ctx);
  try {
    const { slug } = params;
    const name = exchangerSlugToName(slug);
    diagLog("exchangers.getStaticProps.start", {
      slug,
      name,
      nodeEnv: process.env.NODE_ENV,
      useInternal: process.env.USE_INTERNAL,
      base: process.env.NEXT_PUBLIC_BASE,
      internalCms: process.env.INTERNAL_CMS_URL,
    });

    const failuresBefore = upstreamFailureCount();
    const [exchanger, articleCodes, pms] = await Promise.all([
      loadExchanger(slug),
      loadArticleCodes(),
      loadPms(),
    ]);

    // The loaders answer `null` when Strapi times out. «No record» during an upstream failure is not a 404:
    // throw, so ISR keeps the last good page (2026-11-29: 104 lookups without an answer in three minutes).
    if (!exchanger && upstreamFailureCount() !== failuresBefore) {
      throw new Error(`exchanger lookup failed upstream (${slug}), keeping the last good page`);
    }

    if (!exchanger) {
      console.warn("[diag:exchangers.getStaticProps.notFound]", {
        slug,
        name,
        articleCodes: Array.isArray(articleCodes) ? articleCodes.length : null,
        pms: Array.isArray(pms) ? pms.length : null,
        nodeEnv: process.env.NODE_ENV,
        useInternal: process.env.USE_INTERNAL,
        base: process.env.NEXT_PUBLIC_BASE,
      });
      // A brand URL without a record of its own (/exchangers/exway while the record is `exway-io`) goes to the
      // listed exchanger it means; 301 so the search demand lands on the real page.
      const canonical = await resolveExchangerAlias(slug).catch(() => null);
      if (canonical) {
        return {
          redirect: { destination: `/exchangers/${canonical}`, permanent: true },
          revalidate: TTL.slow,
        };
      }
      // Expire the 404 (a slug requested before the record exists must not stick until a restart).
      return { notFound: true, revalidate: TTL.fast };
    }

    const [enrichedExchanger, rawUptime, externalReviews, reviewsPage, reviewCounts] = await Promise.all([
      addExchangerCrossLinking(exchanger, articleCodes as string[], pms as IPm[]),
      // Our monitoring history for this exchanger (null until a day of data exists).
      exchanger.id
        ? initParserFetcher()(
            `history/exchanger/${encodeURIComponent(String(exchanger.id))}?days=${UPTIME_DAYS}`,
          )
        : Promise.resolve(null),
      // Reviews copied from other monitorings (with source); null when the service is down.
      loadExternalReviews(exchanger.id),
      // First page (10) of the reviews, all sources merged by date; "show more" loads the rest from /api/exchanger-reviews.
      exchanger.id ? fetchExchangerReviews({ exchangerId: exchanger.id, locale }) : Promise.resolve(null),
      exchanger.id ? fetchExchangerReviewCounts(exchanger.id) : Promise.resolve(null),
    ]);
    const uptime: IExchangerUptime | null = prepareUptime(rawUptime);

    const displayName = exchanger.display_name || exchanger.name;
    const brand = capitalize(displayName);
    // Brand queries come as «<brand> отзывы» / «<brand> обменник»: say both, with the numbers, in title and description.
    const details = (exchanger.rating_details || null) as IRatingDetails | null;
    const total = details?.reviews?.total ?? exchanger.reviews_count ?? 0;
    const stars = Number(exchanger.admin_rating) || 0;
    const starsText = total > 0 && stars ? (locale === "en" ? stars.toFixed(2) : stars.toFixed(2).replace(".", ",")) : null;
    const sourceNames = (details?.reviews?.sources || []).filter((x) => x.total > 0).map((x) => x.name);
    const level = isTrustLevel(exchanger.trust_level) ? trustLabel(TRUST_LEVELS[exchanger.trust_level], locale) : null;
    const title = total > 0
      ? tr(
          locale,
          `${brand}: отзывы (${total.toLocaleString("ru-RU")}), рейтинг${starsText ? ` ${starsText}` : ""}, курсы обменника`,
          `${brand} exchanger: ${total.toLocaleString("en-US")} reviews${starsText ? `, rating ${starsText}` : ""}, rates`,
        )
      : tr(locale, `Обменник ${brand}: отзывы, курсы и доступность`, `${brand} exchanger: reviews, rates and uptime`);
    const description = total > 0
      ? tr(
          locale,
          `${brand}: ${reviewsText(total, locale)}${sourceNames.length ? ` с ${sourceNames.join(", ")}` : ""}${starsText ? `, оценка ${starsText}` : ""}${level ? `, уровень доверия «${level}»` : ""}. Курсы, доступность и история обменника по данным мониторинга p2pie.`,
          `${brand}: ${reviewsText(total, locale)}${sourceNames.length ? ` from ${sourceNames.join(", ")}` : ""}${starsText ? `, rating ${starsText}` : ""}${level ? `, trust level “${level}”` : ""}. Rates, uptime and history from p2pie monitoring.`,
        )
      : tr(
          locale,
          `${brand}: карточка обменника в мониторинге p2pie. Курсы, доступность по ежечасным проверкам, отзывы клиентов.`,
          `${brand}: exchanger profile on p2pie monitoring. Rates, hourly uptime checks, customer reviews.`,
        );

    const seo: ISEO = {
      title,
      description,
      canonicalSlug: `exchangers/${slug}`,
      updatedAt: exchanger.updatedAt || new Date().toISOString(),
    };

    // The shared search index is Russian; English headers are built on the fly by /api/search-index?lang=en.
    if (locale === "ru") await addHeadersToSearchIndex({
      slug: `exchangers/${slug}`,
      header: `Обменник ${capitalize(displayName)}`,
      wordsToSearchFrom: displayName,
    });

    const exchangerWithMaskedIp = maskExchangerReviewIPs(
      enrichedExchanger || exchanger
    );
    diagLog("exchangers.getStaticProps.ok", {
      slug,
      exchangerName: exchanger.name,
      displayName,
      status: exchanger.status,
      reviews: Array.isArray(exchanger.reviews) ? exchanger.reviews.length : 0,
    });

    return {
      props: {
        exchanger: exchangerWithMaskedIp,
        seo,
        uptime,
        externalReviews,
        initialReviews: reviewsPage ? maskReviewList(reviewsPage.items) : [],
        reviewsTotal: reviewsPage ? reviewsPage.total : 0,
        reviewCounts,
      },
      revalidate: TTL.slow,
    };
  } catch (error) {
    // Never cache an empty shell (it used to stay for an hour as a 200 page without the exchanger): a thrown
    // error makes ISR keep the last good HTML and retry on the next request; a page that was never generated
    // answers 500 until the upstream is back.
    console.error(
      "[getStaticProps] exchanger failed:",
      params?.slug,
      (error as Error)?.message || error,
    );
    throw error;
  }
}

// Single-locale getStaticPaths
export async function getStaticPaths() {
  try {
    const exchangers = (await loadExchangers()) as IExchangerPreview[];
    if (!exchangers || !Array.isArray(exchangers)) {
      console.warn("⚠️ No exchangers found, returning empty paths");
      return {
        paths: [],
        fallback: false,
      };
    }

    const paths = exchangers.map((exchanger) => ({
      params: { slug: exchangerNameToSlug(exchanger.name) },
    }));

    const prerenderLimit = process.env.NEXT_PUBLIC_PRERENDER_LIMIT
      ? Number(process.env.NEXT_PUBLIC_PRERENDER_LIMIT)
      : 5000;

    const slicedPaths = paths.slice(0, prerenderLimit);
    await addPathsToSitemap(paths, { basePath: "exchangers" });
    diagLog("exchangers.getStaticPaths", {
      totalExchangers: exchangers.length,
      totalPaths: paths.length,
      prerenderLimit,
      slicedPaths: slicedPaths.length,
      sample: slicedPaths.slice(0, 5).map((p) => p.params.slug),
    });

    return {
      paths: slicedPaths,
      fallback: "blocking",
    };
  } catch (error) {
    console.error("[diag:exchangers.getStaticPaths.error]", error);
    return {
      paths: [],
      fallback: "blocking",
    };
  }
}
