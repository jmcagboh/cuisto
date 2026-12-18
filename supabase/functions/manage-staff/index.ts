import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

function respond(body: Record<string, unknown>, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  });
}

Deno.serve(async (request) => {
  if (request.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders });
  if (request.method !== 'POST') return respond({ error: 'Méthode non autorisée.' }, 405);

  const authorization = request.headers.get('authorization') || '';
  const token = authorization.match(/^Bearer\s+(.+)$/i)?.[1];
  if (!token) return respond({ error: 'Authentification requise.' }, 401);

  const url = Deno.env.get('SUPABASE_URL');
  const anonKey = Deno.env.get('SUPABASE_ANON_KEY');
  const serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
  if (!url || !anonKey || !serviceRoleKey) {
    console.error('Configuration Supabase manquante pour manage-staff.');
    return respond({ error: 'Service de gestion des comptes indisponible.' }, 500);
  }

  const authClient = createClient(url, anonKey);
  const { data: { user }, error: authError } = await authClient.auth.getUser(token);
  if (authError || !user) return respond({ error: 'Session invalide ou expirée.' }, 401);

  const adminClient = createClient(url, serviceRoleKey, {
    auth: { autoRefreshToken: false, persistSession: false },
  });
  const { data: adminRecord, error: roleError } = await adminClient
    .from('admins')
    .select('user_id')
    .eq('user_id', user.id)
    .maybeSingle();
  if (roleError) {
    console.error('Impossible de vérifier le rôle administrateur:', roleError.message);
    return respond({ error: 'Vérification des droits impossible.' }, 500);
  }
  if (!adminRecord) return respond({ error: 'Action réservée aux administrateurs.' }, 403);

  let payload: unknown;
  try {
    payload = await request.json();
  } catch {
    return respond({ error: 'Requête JSON invalide.' }, 400);
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return respond({ error: 'Requête invalide.' }, 400);
  }
  const action = payload as { action?: unknown; email?: unknown; password?: unknown; role?: unknown; userId?: unknown };

  if (action.action === 'list') {
    const [{ data: admins, error: adminsError }, { data: employees, error: employeesError }] = await Promise.all([
      adminClient.from('admins').select('user_id'),
      adminClient.from('employees').select('user_id, created_at'),
    ]);
    if (adminsError || employeesError) {
      console.error('Impossible de lister les comptes équipe:', adminsError?.message, employeesError?.message);
      return respond({ error: 'Impossible de charger les comptes équipe.' }, 500);
    }

    const records = [
      ...(admins || []).map((record) => ({ user_id: record.user_id, role: 'admin', created_at: null as string | null })),
      ...(employees || []).map((record) => ({ user_id: record.user_id, role: 'employee', created_at: record.created_at })),
    ];
    const results = await Promise.all(records.map(async (record) => {
        const { data, error } = await adminClient.auth.admin.getUserById(record.user_id);
        return {
          error: error?.message || (!data.user ? `Utilisateur ${record.user_id} introuvable.` : ''),
          member: data.user
            ? { id: record.user_id, email: data.user.email || '', role: record.role, created_at: record.created_at || data.user.created_at }
            : null,
        };
      }));
    const failed = results.find((result) => result.error);
    if (failed) {
      console.error('Impossible de lire un compte équipe:', failed.error);
      return respond({ error: 'Impossible de charger tous les comptes équipe.' }, 500);
    }
    const members = results.flatMap((result) => result.member ? [result.member] : []);
    return respond({ members: members.sort((a, b) => a.email.localeCompare(b.email)) });
  }

  if (action.action === 'create') {
    const email = typeof action.email === 'string' ? action.email.trim().toLowerCase() : '';
    const password = typeof action.password === 'string' ? action.password : '';
    const role = action.role;
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) {
      return respond({ error: 'Adresse e-mail invalide.' }, 400);
    }
    if (password.length < 8 || password.length > 72) {
      return respond({ error: 'Le mot de passe provisoire doit contenir entre 8 et 72 caractères.' }, 400);
    }
    if (role !== 'admin' && role !== 'employee') {
      return respond({ error: 'Rôle de compte invalide.' }, 400);
    }

    const { data, error } = await adminClient.auth.admin.createUser({
      email,
      password,
      email_confirm: true,
    });
    if (error || !data.user) {
      return respond({ error: error?.message || 'Création du compte impossible.' }, 400);
    }

    const { error: insertError } = await adminClient
      .from(role === 'admin' ? 'admins' : 'employees')
      .insert({ user_id: data.user.id });
    if (insertError) {
      const { error: rollbackError } = await adminClient.auth.admin.deleteUser(data.user.id);
      if (rollbackError) console.error('Nettoyage du compte créé sans rôle impossible:', rollbackError.message);
      console.error('Attribution du rôle impossible:', insertError.message);
      return respond({ error: 'Le compte a été créé, mais son rôle n’a pas pu être attribué. Contactez le support.' }, 500);
    }
    return respond({ created: true });
  }

  if (action.action === 'deleteEmployee') {
    const userId = typeof action.userId === 'string' ? action.userId : '';
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(userId)) {
      return respond({ error: 'Identifiant de compte invalide.' }, 400);
    }

    const { data: employee, error: employeeError } = await adminClient
      .from('employees')
      .select('user_id')
      .eq('user_id', userId)
      .maybeSingle();
    if (employeeError) {
      console.error('Vérification du compte employé impossible:', employeeError.message);
      return respond({ error: 'Vérification du compte employé impossible.' }, 500);
    }
    if (!employee) return respond({ error: 'Seuls les comptes employés peuvent être supprimés.' }, 403);

    const { error } = await adminClient.auth.admin.deleteUser(userId);
    if (error) {
      console.error('Suppression du compte employé impossible:', error.message);
      return respond({ error: 'Suppression du compte employé impossible.' }, 500);
    }
    return respond({ deleted: true });
  }

  return respond({ error: 'Action inconnue.' }, 400);
});
