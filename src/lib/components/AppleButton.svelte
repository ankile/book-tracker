<script lang="ts">
  import { onMount } from 'svelte';
  import { appleAvailable, authorizeApple, prepareApple } from '$lib/firebase/apple.ts';
  import { finishApple } from '$lib/firebase/auth.ts';

  let { linkTo, pending = $bindable(false) }: { linkTo?: string; pending?: boolean } = $props();
  let visible = $state(false);
  let error = $state('');

  onMount(() => {
    visible = appleAvailable();
    prepareApple();
  });

  async function start() {
    if (pending) return;
    const target = linkTo;
    error = '';
    pending = true;
    try {
      const token = await authorizeApple();
      if (token) await finishApple(token, target);
    } catch (cause) {
      const code = (cause as { code?: string })?.code;
      if (code === 'auth/credential-already-in-use') {
        error = 'This Apple Account is already connected to another reader.';
      } else if (code === 'auth/account-exists-with-different-credential' || code === 'auth/email-already-in-use') {
        error = 'Log in with your password, then connect Apple in My site → Settings.';
      } else {
        error = 'Could not use Apple. Allow pop-ups and try again.';
      }
    } finally {
      pending = false;
    }
  }
</script>

{#if visible}
  <div class="apple">
    <button type="button" disabled={pending} onclick={start}>
      <img src="https://appleid.cdn-apple.com/appleid/button/logo?color=black&scale=2" width="36" height="36" alt="" />
      {linkTo ? 'Connect Apple' : 'Continue with Apple'}
    </button>
    <small>{linkTo
      ? 'Allow this Apple Account to sign in to your existing library, even with Hide My Email.'
      : 'Already have a library? Log in with your password first and connect Apple in My site → Settings. Hide My Email can create a separate library.'}</small>
    {#if error}<p role="alert">{error}</p>{/if}
  </div>
{/if}

<style>
  .apple { display: grid; gap: 0.5rem; margin: 1rem 0; }
  button { display: flex; align-items: center; justify-content: center; border: 0; background: black; color: white; border-radius: 8px; min-height: 44px; font: 500 17px system-ui; cursor: pointer; }
  button:disabled { opacity: 0.55; }
  p { color: firebrick; }
</style>
