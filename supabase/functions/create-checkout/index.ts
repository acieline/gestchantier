import Stripe from "https://esm.sh/stripe@14?target=deno";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const CLE_STRIPE = Deno.env.get("STRIPE_SECRET_KEY")!;
const stripe = new Stripe(CLE_STRIPE, {
  apiVersion: "2024-06-20",
});

// Prix de l'abonnement Gest'Chantier Pro (9,99 €/mois), choisi selon le mode de la clé Stripe :
// une clé réelle (sk_live / rk_live) prend le prix réel, une clé de test prend le prix de test.
const MODE_REEL = /^(sk|rk)_live_/.test(CLE_STRIPE);
const PRIX = MODE_REEL ? "price_1TpG9xDdwgrOHrZ9MXEBY3ys" : "price_1TnvXmDg9CZHPBHHKFA2yHSF";
// TVA française à 20 %, comprise dans le prix : 9,99 € TTC, dont environ 1,66 € de TVA.
// Ce taux existe dans le compte Stripe réel ; le bac à sable de test n'en a pas.
const TVA = MODE_REEL ? "txr_1UloGTDdwgrOHrZ9SeGAsMYT" : null;
const SITE = "https://www.gestchantier.fr";
const JOURS_ESSAI = 14;

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

const reponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });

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
      return reponse({ error: "Session expirée, reconnecte-toi." }, 401);
    }

    const { data: profil } = await supabase
      .from("profils")
      .select("stripe_customer_id")
      .eq("id", user.id)
      .maybeSingle();

    let customerId: string | null = profil?.stripe_customer_id || null;

    // Client enregistré mais inconnu de Stripe (par exemple créé en mode test) : on en crée un nouveau.
    if (customerId) {
      try {
        const client = await stripe.customers.retrieve(customerId);
        if ((client as { deleted?: boolean }).deleted) customerId = null;
      } catch (e) {
        if ((e as { code?: string }).code !== "resource_missing") throw e;
        customerId = null;
      }
    }

    if (!customerId) {
      const client = await stripe.customers.create({
        email: user.email,
        metadata: { supabase_user_id: user.id },
      });
      customerId = client.id;
      await supabase.from("profils").upsert({ id: user.id, stripe_customer_id: customerId });
    }

    // L'essai gratuit n'est offert qu'au premier abonnement.
    const dejaAbonne = await stripe.subscriptions.list({ customer: customerId, status: "all", limit: 1 });
    const essai = dejaAbonne.data.length === 0;

    const session = await stripe.checkout.sessions.create({
      customer: customerId,
      payment_method_types: ["card"],
      line_items: [{ price: PRIX, quantity: 1, ...(TVA ? { tax_rates: [TVA] } : {}) }],
      mode: "subscription",
      locale: "fr",
      ...(essai ? { subscription_data: { trial_period_days: JOURS_ESSAI } } : {}),
      success_url: `${SITE}/?success=true`,
      cancel_url: `${SITE}/?canceled=true`,
    });

    return reponse({ url: session.url });
  } catch (error) {
    return reponse({ error: (error as Error).message }, 400);
  }
});
