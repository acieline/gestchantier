import Stripe from "https://esm.sh/stripe@14?target=deno";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const stripe = new Stripe(Deno.env.get("STRIPE_SECRET_KEY")!, {
  apiVersion: "2024-06-20",
});

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

// Tables qui contiennent les données de l'utilisateur (colonne user_id)
const TABLES = ["clients", "chantiers", "devis", "factures", "rdv", "taches", "temps"];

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

    // 1. Identifier l'utilisateur à partir de son jeton de connexion (jamais à partir du corps de la requête)
    const token = (req.headers.get("Authorization") || "").replace("Bearer ", "");
    const { data: authData, error: authError } = await supabase.auth.getUser(token);
    const user = authData?.user;
    if (authError || !user) {
      return reponse({ error: "Session expirée. Reconnecte-toi puis réessaie." }, 401);
    }
    const userId = user.id;

    // 2. Annuler les abonnements Stripe encore actifs
    const { data: profil } = await supabase
      .from("profils")
      .select("stripe_customer_id")
      .eq("id", userId)
      .maybeSingle();

    if (profil?.stripe_customer_id) {
      let abonnements: { data: { id: string; status: string }[] } = { data: [] };
      try {
        abonnements = await stripe.subscriptions.list({
          customer: profil.stripe_customer_id,
          status: "all",
          limit: 100,
        });
      } catch (e) {
        // Client inconnu de Stripe (par exemple créé en mode test) : rien à annuler,
        // la suppression du compte doit quand même aller au bout.
        if ((e as { code?: string }).code !== "resource_missing") throw e;
      }
      for (const abo of abonnements.data) {
        if (!["canceled", "incomplete_expired"].includes(abo.status)) {
          await stripe.subscriptions.cancel(abo.id);
        }
      }
    }

    // 2 bis. Effacer le client chez RevenueCat (l'abonnement App Store / Google Play,
    // lui, se résilie depuis le téléphone : l'appli le rappelle avant la suppression)
    const rcKey = Deno.env.get("REVENUECAT_SECRET_KEY");
    if (rcKey) {
      const r = await fetch(
        `https://api.revenuecat.com/v1/subscribers/${encodeURIComponent(userId)}`,
        { method: "DELETE", headers: { Authorization: `Bearer ${rcKey}` } },
      );
      if (!r.ok && r.status !== 404) console.error("Suppression RevenueCat :", r.status);
    }

    // 3. Effacer toutes les données de l'utilisateur
    for (const table of TABLES) {
      const { error } = await supabase.from(table).delete().eq("user_id", userId);
      if (error) throw new Error(`Suppression ${table} : ${error.message}`);
    }
    const { error: profilError } = await supabase.from("profils").delete().eq("id", userId);
    if (profilError) throw new Error(`Suppression profil : ${profilError.message}`);

    // 4. Supprimer le compte de connexion
    const { error: deleteError } = await supabase.auth.admin.deleteUser(userId);
    if (deleteError) throw new Error(`Suppression du compte : ${deleteError.message}`);

    return reponse({ ok: true });
  } catch (e) {
    return reponse({ error: (e as Error).message || String(e) }, 500);
  }
});
