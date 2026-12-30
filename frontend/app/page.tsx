import { ArrowRight, AudioLines, LockKeyhole, Mic2 } from 'lucide-react';
import { access } from '@/lib/access';
import InterviewApp from './interview-app';
import styles from './welcome.module.css';

export const dynamic = 'force-dynamic';

function VoicePrint() {
  return (
    <div className={styles.wave} aria-hidden="true">
      {Array.from({ length: 81 }, (_, i) => {
        const x = i / 80;
        const size = Math.sin(x * Math.PI) *
          (0.58 + 0.33 * Math.sin(29 * x + 0.35)) *
          (0.65 + 0.3 * Math.sin(136 * x));
        return <i key={i} style={{ height: (4 + 104 * size) + '%', opacity: 0.4 + size }} />;
      })}
    </div>
  );
}

type Props = { searchParams: Promise<{ invitation?: string }> };

export default async function Page({ searchParams }: Props) {
  const viewer = await access();
  if (viewer.state === 'active') return <InterviewApp admin={viewer.member.admin} />;

  const rejected = (await searchParams).invitation === 'required';
  const screens = {
    anonymous: {
      title: 'Welcome to MockMate',
      detail: 'Sign in or create an account with the email address you were invited to use.',
    },
    pending: {
      title: rejected ? 'Invitation required' : 'Activate your invitation',
      detail: rejected
        ? 'We couldn’t match this account to an active invitation. Check with the person who invited you or switch accounts.'
        : 'We’ll check your verified email and link this invitation to your account.',
    },
    verify: {
      title: 'Verify your email',
      detail: 'Follow the verification link in your inbox, then sign out and sign back in to continue.',
    },
    unavailable: {
      title: 'Sign-in unavailable',
      detail: 'We can’t check beta access right now. Please try again later.',
    },
  };
  const copy = screens[viewer.state];
  return (
    <main className={styles.shell}>
      <header className={styles.header}>
        <div><AudioLines size={25} aria-hidden="true" />MockMate</div>
        <span>Private beta</span>
      </header>
      <div className={styles.grid}>
        <section className={styles.intro}>
          <h1>Practice your next<br />interview <em>out loud.</em></h1>
          <p>Choose a role, talk through practice questions and get a personal scorecard.</p>
          <VoicePrint />
        </section>
        <section className={styles.card} aria-labelledby="access-heading">
          <div className={styles.symbol}><Mic2 size={25} aria-hidden="true" /></div>
          <h2 id="access-heading">{copy.title}</h2>
          <p>{copy.detail}</p>
          {viewer.state === 'anonymous' && <>
            <a className={styles.primary} href="/auth/login">Sign in <ArrowRight size={18} /></a>
            <a className={styles.secondary} href="/auth/login?screen_hint=signup">Create account</a>
          </>}
          {viewer.state === 'pending' && (
            <form action="/api/beta/activate" method="post">
              <button className={styles.primary}>{rejected ? 'Check again' : 'Activate invitation'} <ArrowRight size={18} /></button>
            </form>
          )}
          {(viewer.state === 'pending' || viewer.state === 'verify') &&
            <a className={styles.secondary} href="/auth/logout">Sign out</a>}
          {viewer.state === 'unavailable' &&
            <form action="/" method="get"><button className={styles.secondary}>Try again</button></form>}
          <div className={styles.note}><LockKeyhole size={14} aria-hidden="true" />Invite only · Sign-in by Auth0</div>
        </section>
      </div>
    </main>
  );
}
