/**
 * Members page for the org selected in the switcher: members with role
 * changes and removal (GET/PATCH/DELETE /orgs/:slug/members), invites
 * (POST/GET/DELETE /orgs/:slug/invites), service keys (POST /keys
 * { org, kind: 'service' }) and team-org creation (POST /orgs).
 */

export const membersCss = `
.dx-members .dx-row { grid-template-columns: minmax(0, 1.4fr) minmax(0, 1fr) minmax(0, 9rem) auto; }
.dx-invites .dx-row { grid-template-columns: minmax(0, 1.4fr) 6rem minmax(0, 1fr) auto; }
.dx-skeys .dx-row { grid-template-columns: minmax(0, 1.2fr) minmax(0, 1fr) minmax(0, 1fr) auto; }
.dx-skeys code { color: var(--ink); font-size: .8rem; }
.dx-who { font-weight: 500; color: var(--ink); }
.dx-you { color: var(--ink-2); font-weight: 400; font-size: .78rem; }
.dx-org-panel { background: var(--card); border: 1px solid var(--rule); border-radius: var(--radius); padding: 1.25rem 1.35rem; }
@media (max-width: 760px) {
  .dx-members .dx-row, .dx-invites .dx-row, .dx-skeys .dx-row { grid-template-columns: minmax(0, 1fr) auto; }
  .dx-row-head { display: none !important; }
  .dx-hide-sm { display: none; }
  .dx-org-panel { padding: 1rem; }
}
`;

export const membersScript = String.raw`
  function dxOrgState() {
    var current = dxCurrentOrg();
    var slug = current ? current.slug : '';
    if (!dx.org || dx.org.slug !== slug) {
      dx.org = {
        slug: slug, loading: false, loaded: false, error: '',
        org: null, members: [], invites: [], invitesError: '', keys: [], keysError: '',
        invitePending: false, inviteError: '', inviteToken: null, inviteDraft: { who: '', role: 'member' },
        rolePending: {}, removePending: {}, memberError: '',
        createPending: false, createError: '', createDraft: { name: '', slug: '' },
        keyPending: false, keyError: '', revealKey: null, keyDraft: ''
      };
    }
    return dx.org;
  }
  function dxLoadOrg() {
    var o = dxOrgState();
    if (o.loading || !o.slug) return;
    o.loading = true;
    o.error = '';
    o.invitesError = '';
    o.keysError = '';
    var slug = o.slug;
    var path = '/orgs/' + encodeURIComponent(slug);
    apiFetch(path).then(function(r) {
      if (!r || r.error || !r.org) {
        o.error = dxErr(r, 'Unable to load members.');
        return;
      }
      o.org = r.org;
      o.members = r.members || [];
      var manage = r.org.role === 'owner' || r.org.role === 'admin';
      if (!manage || r.org.personal) return;
      return Promise.all([
        apiFetch(path + '/invites').then(function(ri) {
          if (ri && !ri.error) o.invites = ri.invites || [];
          else o.invitesError = dxErr(ri, 'Unable to load invites.');
        }),
        apiFetch('/keys?org=' + encodeURIComponent(slug)).then(function(rk) {
          if (rk && !rk.error) o.keys = (rk.keys || []).filter(function(k) { return k.kind === 'service'; });
          else o.keysError = dxErr(rk, 'Unable to load service keys.');
        })
      ]);
    }).catch(function(e) {
      if (!dxIsUnauthorized(e)) o.error = dxNetworkError();
    }).then(function() {
      o.loading = false;
      o.loaded = true;
      if (state.section === 'members') rerenderMain();
    });
  }
  function dxCreateOrgForm(o) {
    return '<form class="dx-form" data-dx-form="org-create">' +
      '<label class="dx-field"><span>Name</span><input name="name" maxlength="80" required placeholder="Acme Studio" autocomplete="organization" value="' + attr(o.createDraft.name) + '"' + (o.createPending ? ' disabled' : '') + '></label>' +
      '<label class="dx-field"><span>Slug</span><input name="slug" maxlength="39" required placeholder="acme" pattern="[a-z0-9-]+" autocomplete="off" value="' + attr(o.createDraft.slug) + '"' + (o.createPending ? ' disabled' : '') + '></label>' +
      '<button class="btn solid btn-sm" type="submit"' + (o.createPending ? ' disabled aria-busy="true"' : '') + '>' + (o.createPending ? 'Creating…' : 'Create organization') + '</button>' +
    '</form>' + (o.createError ? '<div style="margin-top:.6rem">' + dxErrorBox(o.createError) + '</div>' : '');
  }
  function renderMembersPage() {
    var o = dxOrgState();
    var current = dxCurrentOrg();
    if (!o.loaded && !o.loading) setTimeout(dxLoadOrg, 0);
    var head = '<header class="page-head"><div><h1 class="page-title">Members</h1>' +
      '<p class="page-sub">' + escapeHtml(dxOrgName(current)) + ' · ' + planTag(state.me.tier) + '</p></div></header>';
    var createSection = '<section class="set-section"><h2>New organization</h2>' +
      '<p class="set-blurb">A team organization shares sites, files, domains, keys and one plan between its members.</p>' +
      '<div class="dx-org-panel">' + dxCreateOrgForm(o) + '</div></section>';
    if (state.me.key_kind === 'service') {
      return '<div class="page page-members">' + head + '<div class="empty subtle">This dashboard is signed in with a service key. Sign in with GitHub to manage members.</div></div>';
    }
    if (o.error) {
      return '<div class="page page-members">' + head + dxErrorBox(o.error, 'org-retry') + '</div>';
    }
    if (!o.org) {
      return '<div class="page page-members">' + head + '<div class="loading">loading members…</div></div>';
    }
    if (o.org.personal) {
      return '<div class="page page-members">' + head +
        '<div class="empty subtle" style="margin-bottom:2rem"><span class="empty-mark">∅</span>Your personal space is just you. Create a team organization to invite people.</div>' +
        createSection + '</div>';
    }
    var myRole = o.org.role;
    var manage = myRole === 'owner' || myRole === 'admin';
    var meId = state.me.id;
    var roles = myRole === 'owner' ? ['member', 'admin', 'owner'] : ['member', 'admin'];

    var inviteSection = manage
      ? '<section class="set-section"><h2>Invite someone</h2>' +
          (o.inviteToken
            ? '<div class="dx-secret ph-no-capture"><div class="dx-secret-label">Invite created. Send this to ' + escapeHtml(o.inviteToken.to) + ' — it is shown only once.</div>' +
                '<code>vanish org accept ' + escapeHtml(o.inviteToken.token) + '</code>' +
                '<button class="btn ghost btn-sm" data-action="copy" data-text="' + attr('vanish org accept ' + o.inviteToken.token) + '" data-msg="Invite command copied">Copy</button>' +
                '<button class="btn ghost btn-sm" data-dx="invite-hide">Done</button></div>'
            : '') +
          '<div class="dx-org-panel"><form class="dx-form" data-dx-form="org-invite">' +
            '<label class="dx-field" style="flex-basis:260px"><span>Email or GitHub username</span><input name="who" required autocomplete="off" placeholder="ada@example.com or @ada" value="' + attr(o.inviteDraft.who) + '"' + (o.invitePending ? ' disabled' : '') + '></label>' +
            '<label class="dx-field" style="flex:0 1 9rem"><span>Role</span><select name="role"' + (o.invitePending ? ' disabled' : '') + '>' +
              roles.map(function(r) { return '<option value="' + r + '"' + (r === o.inviteDraft.role ? ' selected' : '') + '>' + r + '</option>'; }).join('') +
            '</select></label>' +
            '<button class="btn solid btn-sm" type="submit"' + (o.invitePending ? ' disabled aria-busy="true"' : '') + '>' + (o.invitePending ? 'Inviting…' : 'Create invite') + '</button>' +
          '</form>' +
          '<p class="dx-note" style="margin-top:.6rem">Invites last 7 days and only work for that email or GitHub account.</p>' +
          (o.inviteError ? '<div style="margin-top:.6rem">' + dxErrorBox(o.inviteError) + '</div>' : '') +
          '</div></section>'
      : '';

    var memberRows = o.members.map(function(m) {
      var isMe = m.user_id === meId;
      var canEdit = manage && !isMe && (myRole === 'owner' || m.role !== 'owner');
      var busy = o.rolePending[m.user_id] || o.removePending[m.user_id];
      var roleCell = canEdit
        ? '<select class="dx-select" data-dx-change="member-role" data-user="' + attr(m.user_id) + '" aria-label="Role for ' + attr(m.username || m.user_id) + '"' + (busy ? ' disabled' : '') + '>' +
            (roles.indexOf(m.role) === -1 ? '<option value="' + attr(m.role) + '" selected>' + escapeHtml(m.role) + '</option>' : '') +
            roles.map(function(r) { return '<option value="' + r + '"' + (r === m.role ? ' selected' : '') + '>' + r + '</option>'; }).join('') +
          '</select>'
        : '<span class="pill ' + (m.role === 'owner' ? 'pill-gold' : 'pill-mute') + '">' + escapeHtml(m.role) + '</span>';
      var action = isMe
        ? '<button class="btn danger-ghost btn-xs" data-dx="member-remove" data-user="' + attr(m.user_id) + '" data-name="' + attr(m.username || 'you') + '" data-self="1"' + (busy ? ' disabled' : '') + '>Leave</button>'
        : (manage && (myRole === 'owner' || m.role !== 'owner')
          ? '<button class="btn danger-ghost btn-xs" data-dx="member-remove" data-user="' + attr(m.user_id) + '" data-name="' + attr(m.username || m.user_id) + '"' + (busy ? ' disabled' : '') + '>Remove</button>'
          : '');
      return '<div class="dx-row">' +
        '<div class="dx-ellipsis"><span class="dx-who">@' + escapeHtml(m.username || 'unknown') + '</span>' + (isMe ? ' <span class="dx-you">you</span>' : '') +
          (m.email ? '<div class="dx-visits-k dx-ellipsis">' + escapeHtml(m.email) + '</div>' : '') + '</div>' +
        '<div class="dx-visits-k dx-hide-sm">joined ' + fmtDate(parseSqlDate(m.joined_at)) + '</div>' +
        '<div>' + roleCell + '</div>' +
        '<div>' + action + '</div>' +
      '</div>';
    }).join('');
    var membersSection = '<section class="set-section"><h2>Members · ' + o.members.length + '</h2>' +
      (o.memberError ? '<div style="margin-bottom:.75rem">' + dxErrorBox(o.memberError) + '</div>' : '') +
      '<div class="dx-table dx-members"><div class="dx-row dx-row-head"><div>Member</div><div>Joined</div><div>Role</div><div></div></div>' + memberRows + '</div></section>';

    var invitesSection = '';
    if (manage) {
      var inviteRows = o.invites.map(function(i) {
        var who = i.email || (i.github_username ? '@' + i.github_username : 'anyone with the token');
        return '<div class="dx-row"><div class="dx-ellipsis dx-who">' + escapeHtml(who) + '</div>' +
          '<div class="dx-hide-sm"><span class="pill pill-mute">' + escapeHtml(i.role) + '</span></div>' +
          '<div class="dx-visits-k">expires ' + fmtDate(parseSqlDate(i.expires_at)) + '</div>' +
          '<div><button class="btn danger-ghost btn-xs" data-dx="invite-revoke" data-invite="' + attr(i.id) + '" data-name="' + attr(who) + '">Revoke</button></div></div>';
      }).join('');
      invitesSection = '<section class="set-section"><h2>Pending invites</h2>' +
        (o.invitesError ? dxErrorBox(o.invitesError, 'org-retry')
          : (o.invites.length ? '<div class="dx-table dx-invites">' + inviteRows + '</div>' : dxEmpty('No pending invites.'))) +
      '</section>';
    }

    var keysSection = '';
    if (manage) {
      var keyRows = o.keys.map(function(k) {
        return '<div class="dx-row' + (k.revoked ? ' revoked' : '') + '"><div class="dx-ellipsis dx-who">' + escapeHtml(k.name) + '</div>' +
          '<div><code>' + escapeHtml(k.prefix) + '…</code></div>' +
          '<div class="dx-visits-k dx-hide-sm">' + (k.last_used_at ? 'used ' + fmtAgo(parseSqlDate(k.last_used_at)) : 'never used') + '</div>' +
          '<div>' + (k.revoked ? '<span class="pill pill-mute">revoked</span>' : '<button class="btn danger-ghost btn-xs" data-dx="skey-revoke" data-prefix="' + attr(k.prefix) + '">Revoke</button>') + '</div></div>';
      }).join('');
      keysSection = '<section class="set-section"><h2>Service keys</h2>' +
        '<p class="set-blurb">Service keys belong to the organization, not to a person: they keep working when their creator leaves. Use them for CI.</p>' +
        (o.revealKey
          ? '<div class="dx-secret ph-no-capture"><div class="dx-secret-label">' + escapeHtml(o.revealKey.name) + ' · save it now, it is shown only once.</div><code>' + escapeHtml(o.revealKey.key) + '</code>' +
              '<button class="btn ghost btn-sm" data-action="copy" data-text="' + attr(o.revealKey.key) + '" data-msg="Key copied">Copy</button>' +
              '<button class="btn ghost btn-sm" data-dx="skey-hide">Done</button></div>'
          : '') +
        '<div class="dx-org-panel" style="margin-bottom:.9rem"><form class="dx-form" data-dx-form="skey-create">' +
          '<label class="dx-field"><span>Key name</span><input name="name" maxlength="64" required placeholder="github-actions" autocomplete="off" value="' + attr(o.keyDraft) + '"' + (o.keyPending ? ' disabled' : '') + '></label>' +
          '<button class="btn solid btn-sm" type="submit"' + (o.keyPending ? ' disabled aria-busy="true"' : '') + '>' + (o.keyPending ? 'Creating…' : 'Create service key') + '</button>' +
        '</form>' + (o.keyError ? '<div style="margin-top:.6rem">' + dxErrorBox(o.keyError) + '</div>' : '') + '</div>' +
        (o.keysError ? dxErrorBox(o.keysError, 'org-retry') : (o.keys.length ? '<div class="dx-table dx-skeys">' + keyRows + '</div>' : dxEmpty('No service keys yet.'))) +
      '</section>';
    }

    var readOnly = manage ? '' : '<p class="set-blurb">You are a member of this organization. Owners and admins manage invites, roles and service keys.</p>';
    return '<div class="page page-members">' + head + readOnly + inviteSection + membersSection + invitesSection + keysSection + createSection + '</div>';
  }

  function dxReloadOrg() {
    var o = dxOrgState();
    o.loaded = false;
    dxLoadOrg();
  }
  dxOn('org-retry', function() { dxReloadOrg(); });
  dxOn('invite-hide', function() { dxOrgState().inviteToken = null; rerenderMain(); });
  dxOn('skey-hide', function() { dxOrgState().revealKey = null; rerenderMain(); });

  dxOnForm('org-invite', function(form) {
    var o = dxOrgState();
    if (o.invitePending) return;
    var who = String(form.querySelector('[name="who"]').value || '').trim();
    var role = form.querySelector('[name="role"]').value;
    o.inviteDraft = { who: who, role: role };
    if (!who) { o.inviteError = 'Enter an email address or a GitHub username.'; rerenderMain(); return; }
    var body = { role: role };
    if (who.indexOf('@') > 0) body.email = who; else body.github_username = who.replace(/^@/, '');
    o.invitePending = true;
    o.inviteError = '';
    rerenderMain();
    apiFetch('/orgs/' + encodeURIComponent(o.slug) + '/invites', dxJsonOpts('POST', body)).then(function(r) {
      o.invitePending = false;
      if (r && r.token) {
        o.inviteToken = { token: r.token, to: who };
        o.inviteDraft = { who: '', role: 'member' };
        toast('invite created');
        dxReloadOrg();
      } else {
        o.inviteError = dxErr(r, 'Unable to create the invite.');
      }
      rerenderMain();
    }, function(e) {
      o.invitePending = false;
      if (!dxIsUnauthorized(e)) o.inviteError = dxNetworkError();
      rerenderMain();
    });
  });

  dxOn('invite-revoke', function(el) {
    var o = dxOrgState();
    var id = el.getAttribute('data-invite');
    openConfirm({
      title: 'Revoke this invite?',
      body: 'The invite for ' + el.getAttribute('data-name') + ' will stop working immediately.',
      confirmLabel: 'Revoke invite',
      onConfirm: function() {
        apiFetch('/orgs/' + encodeURIComponent(o.slug) + '/invites/' + encodeURIComponent(id), { method: 'DELETE' }).then(function(r) {
          if (r && r.ok) { toast('invite revoked'); dxReloadOrg(); }
          else { toast('error: ' + dxErr(r, 'unable to revoke the invite')); dxReloadOrg(); }
        }, function(e) { if (!dxIsUnauthorized(e)) toast('network error'); });
      }
    });
  });

  dxOnChange('member-role', function(el) {
    var o = dxOrgState();
    var userId = el.getAttribute('data-user');
    var role = el.value;
    var member = o.members.find(function(m) { return m.user_id === userId; });
    if (!member || member.role === role) return;
    // Put the select back until the change is confirmed.
    rerenderMain();
    openConfirm({
      title: 'Make @' + (member.username || userId) + ' ' + (role === 'admin' ? 'an admin' : 'a' + (role === 'owner' ? 'n owner' : ' member')) + '?',
      body: role === 'owner'
        ? 'Owners can manage billing, members and other owners, and can remove you.'
        : role === 'admin'
          ? 'Admins can invite and remove members, change the plan and create service keys.'
          : 'They keep access to the organization but can no longer manage members, billing or service keys.',
      confirmLabel: 'Change role',
      destructive: role === 'member',
      onConfirm: function() {
        o.rolePending[userId] = true;
        o.memberError = '';
        rerenderMain();
        apiFetch('/orgs/' + encodeURIComponent(o.slug) + '/members/' + encodeURIComponent(userId), dxJsonOpts('PATCH', { role: role })).then(function(r) {
          delete o.rolePending[userId];
          if (r && r.member) {
            o.members = o.members.map(function(m) { return m.user_id === userId ? Object.assign({}, m, { role: r.member.role }) : m; });
            toast('role changed to ' + role);
          } else {
            o.memberError = dxErr(r, 'Unable to change the role.');
          }
          rerenderMain();
        }, function(e) {
          delete o.rolePending[userId];
          if (!dxIsUnauthorized(e)) o.memberError = dxNetworkError();
          rerenderMain();
        });
      }
    });
  });

  dxOn('member-remove', function(el) {
    var o = dxOrgState();
    var userId = el.getAttribute('data-user');
    var self = el.getAttribute('data-self') === '1';
    var name = el.getAttribute('data-name');
    openConfirm({
      title: self ? 'Leave ' + dxOrgName(o.org) + '?' : 'Remove @' + name + '?',
      body: self
        ? 'You lose access to its sites, files and keys right away. Your personal space is not affected.'
        : '@' + name + ' loses access right away. Their personal keys for this organization stop working; sites they published stay.',
      confirmLabel: self ? 'Leave organization' : 'Remove member',
      onConfirm: function() {
        o.removePending[userId] = true;
        o.memberError = '';
        rerenderMain();
        apiFetch('/orgs/' + encodeURIComponent(o.slug) + '/members/' + encodeURIComponent(userId), { method: 'DELETE' }).then(function(r) {
          delete o.removePending[userId];
          if (r && r.ok) {
            if (self) {
              toast('you left ' + dxOrgName(o.org));
              dxResetOrgCaches();
              return fetchAll();
            }
            o.members = o.members.filter(function(m) { return m.user_id !== userId; });
            toast('member removed');
          } else {
            o.memberError = dxErr(r, 'Unable to remove this member.');
          }
          rerenderMain();
        }, function(e) {
          delete o.removePending[userId];
          if (!dxIsUnauthorized(e)) o.memberError = dxNetworkError();
          rerenderMain();
        });
      }
    });
  });

  dxOnForm('skey-create', function(form) {
    var o = dxOrgState();
    if (o.keyPending) return;
    var name = String(form.querySelector('[name="name"]').value || '').trim();
    o.keyDraft = name;
    if (!name) { o.keyError = 'Name the key.'; rerenderMain(); return; }
    o.keyPending = true;
    o.keyError = '';
    rerenderMain();
    apiFetch('/keys', dxJsonOpts('POST', { name: name.slice(0, 64), org: o.slug, kind: 'service' })).then(function(r) {
      o.keyPending = false;
      if (r && r.api_key) {
        o.revealKey = { key: r.api_key, name: r.name };
        o.keyDraft = '';
        dxReloadOrg();
      } else {
        o.keyError = dxErr(r, 'Unable to create the key.');
      }
      rerenderMain();
    }, function(e) {
      o.keyPending = false;
      if (!dxIsUnauthorized(e)) o.keyError = dxNetworkError();
      rerenderMain();
    });
  });

  dxOn('skey-revoke', function(el) {
    var o = dxOrgState();
    var prefix = el.getAttribute('data-prefix');
    openConfirm({
      title: 'Revoke service key ' + prefix + '…?',
      body: 'Anything using it (CI, scripts) gets 401 errors immediately.',
      confirmLabel: 'Revoke key',
      onConfirm: function() {
        apiFetch('/keys/' + encodeURIComponent(prefix), { method: 'DELETE' }).then(function(r) {
          if (r && r.ok) { toast('key revoked'); dxReloadOrg(); }
          else { toast('error: ' + dxErr(r, 'unable to revoke the key')); dxReloadOrg(); }
        }, function(e) { if (!dxIsUnauthorized(e)) toast('network error'); });
      }
    });
  });

  dxOnForm('org-create', function(form) {
    var o = dxOrgState();
    if (o.createPending) return;
    var name = String(form.querySelector('[name="name"]').value || '').trim();
    var slug = String(form.querySelector('[name="slug"]').value || '').trim().toLowerCase();
    o.createDraft = { name: name, slug: slug };
    o.createPending = true;
    o.createError = '';
    rerenderMain();
    apiFetch('/orgs', dxJsonOpts('POST', { name: name, slug: slug })).then(function(r) {
      if (!r || r.error || !r.org) {
        o.createPending = false;
        o.createError = dxErr(r, 'Unable to create the organization.');
        rerenderMain();
        return;
      }
      return apiFetch('/me/org', dxJsonOpts('POST', { org: r.org.slug })).then(function() {
        dxResetOrgCaches();
        toast('created ' + (r.org.name || r.org.slug));
        return fetchAll();
      });
    }).catch(function(e) {
      o.createPending = false;
      if (!dxIsUnauthorized(e)) { o.createError = dxNetworkError(); rerenderMain(); }
    });
  });
`;
