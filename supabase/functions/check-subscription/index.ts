import Stripe from "https://esm.sh/stripe@14?target=deno";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const stripe = new Stripe(Deno.env.get("STRIPE_SECRET_KEY")!, {
  apiVersion: "2024-06-20",
});

// Clé secrète RevenueCat (API v1). Si elle n'est pas définie, seul Stripe est vérifié.
const REVENUECAT_SECRET_KEY = Deno.env.get("REVENUECAT_SECRET_KEY") || "";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

const reponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });

const ACTIFS = ["trialing", "active"];

// Abonnement Stripe (paiement sur le site)
async function statutStripe(supabase: ReturnType<typeof createClient>, userId: string) {
  const { data: profil } = await supabase
    .from("profils")
    .select("stripe_customer_id")
    .eq("id", userId)
    .maybeSingle();

  if (!profil?.stripe_customer_id) return null;

  let subscriptions;
  try {
    // status "all" : un abonnement résilié compte aussi. L'écran propose alors de réactiver
    // l'abonnement, et non un essai gratuit que create-checkout ne redonne pas.
    subscriptions = await stripe.subscriptions.list({
      customer: profil.stripe_customer_id,
      status: "all",
      limit: 10,
    });
  } catch (e) {
    // Client inconnu de Stripe (par exemple créé en mode test) : pas d'abonnement.
    if ((e as { code?: string }).code === "resource_missing") return null;
    throw e;
  }
  if (subscriptions.data.length === 0) return null;

  // Un abonnement en cours passe en premier ; sinon le plus récent (Stripe les renvoie du plus récent au plus ancien).
  const sub = subscriptions.data.find((s) => ACTIFS.includes(s.status)) || subscriptions.data[0];
  return {
    status: sub.status,
    source: "stripe",
    trialEnd: sub.trial_end,
    currentPeriodEnd: sub.current_period_end,
  };
}

// Abonnement App Store / Google Play (géré par RevenueCat)
async function statutStore(userId: string) {
  if (!REVENUECAT_SECRET_KEY) return null;

  const res = await fetch(
    `https://api.revenuecat.com/v1/subscribers/${encodeURIComponent(userId)}`,
    { headers: { Authorization: `Bearer ${REVENUECAT_SECRET_KEY}` } },
  );
  if (!res.ok) throw new Error(`RevenueCat ${res.status}`);
  const { subscriber } = await res.json();

  const maintenant = Date.now();
  const droits = Object.values(subscriber?.entitlements || {}) as Record<string, string | null>[];
  for (const droit of droits) {
    const fin = droit.expires_date ? Date.parse(droit.expires_date) : null;
    const grace = droit.grace_period_expires_date ? Date.parse(droit.grace_period_expires_date) : null;
    const actif = fin === null || fin > maintenant || (grace !== null && grace > maintenant);
    if (!actif) continue;

    const abo = subscriber?.subscriptions?.[droit.product_identifier || ""] || {};
    return {
      status: abo.period_type === "trial" ? "trialing" : "active",
      source: abo.store || "store",
      currentPeriodEnd: fin ? Math.floor(fin / 1000) : null,
      managementUrl: subscriber?.management_url || null,
    };
  }
  return null;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }

  try {
    const supabase = createClient(
      Deno.env.get("SUPABASE_URL")!,
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
    );

    // L'utilisateur est identifié par son jeton de connexion, pas par le corps de la requête.
    const token = (req.headers.get("Authorization") || "").replace("Bearer ", "");
    const { data: authData, error: authError } = await supabase.auth.getUser(token);
    const user = authData?.user;
    if (authError || !user) {
      return reponse({ status: "no_subscription", error: "Session expirée." }, 401);
    }

    const stripeInfo = await statutStripe(supabase, user.id);
    if (stripeInfo && ACTIFS.includes(stripeInfo.status)) {
      return reponse(stripeInfo);
    }

    let storeInfo = null;
    try {
      storeInfo = await statutStore(user.id);
    } catch (e) {
      console.error("Vérification RevenueCat impossible :", (e as Error).message);
    }
    if (storeInfo) return reponse(storeInfo);

    return reponse(stripeInfo || { status: "no_subscription" });
  } catch (error) {
    return reponse({ error: (error as Error).message }, 400);
  }
});
