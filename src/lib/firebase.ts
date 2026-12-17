import { initializeApp } from 'firebase/app';
import {
  GoogleAuthProvider,
  getAuth,
  signInWithPopup,
  signOut,
} from 'firebase/auth';
import {
  collection,
  doc,
  getDocFromServer,
  getDocs,
  getFirestore,
  limit,
  query,
  serverTimestamp,
  setDoc,
  where,
} from 'firebase/firestore';
import firebaseConfig from '../../firebase-applet-config.json';
import { OutletConfig, OutletId, ScheduleData } from '../types/schedule';
import {
  OUTLETS,
  computeScheduleMetrics,
  makeScheduleId,
} from '../utils/scheduleDefaults';

const app = initializeApp(firebaseConfig);
export const db = getFirestore(app, firebaseConfig.firestoreDatabaseId);
export const auth = getAuth(app);
export const googleProvider = new GoogleAuthProvider();

export enum OperationType {
  CREATE = 'create',
  UPDATE = 'update',
  DELETE = 'delete',
  LIST = 'list',
  GET = 'get',
  WRITE = 'write',
}

export interface FirestoreErrorInfo {
  error: string;
  operationType: OperationType;
  path: string | null;
  authInfo: {
    userId?: string | null;
    email?: string | null;
    emailVerified?: boolean | null;
    isAnonymous?: boolean | null;
    tenantId?: string | null;
    providerInfo?: {
      providerId?: string | null;
      email?: string | null;
    }[];
  };
}

export function handleFirestoreError(
  error: unknown,
  operationType: OperationType,
  path: string | null
): never {
  const errInfo: FirestoreErrorInfo = {
    error: error instanceof Error ? error.message : String(error),
    authInfo: {
      userId: auth.currentUser?.uid,
      email: auth.currentUser?.email,
      emailVerified: auth.currentUser?.emailVerified,
      isAnonymous: auth.currentUser?.isAnonymous,
      tenantId: auth.currentUser?.tenantId,
      providerInfo:
        auth.currentUser?.providerData?.map((provider) => ({
          providerId: provider.providerId,
          email: provider.email,
        })) || [],
    },
    operationType,
    path,
  };
  console.error('Firestore Error: ', JSON.stringify(errInfo));
  throw new Error(JSON.stringify(errInfo));
}

export async function testFirestoreConnection(): Promise<boolean> {
  try {
    await getDocFromServer(doc(db, 'test', 'connection'));
    return true;
  } catch (error) {
    if (
      error instanceof Error &&
      error.message.includes('the client is offline')
    ) {
      console.error('Please check your Firebase configuration.');
    }
    return false;
  }
}

export async function signInWithGoogle(): Promise<void> {
  await signInWithPopup(auth, googleProvider);
}

export async function signOutGoogle(): Promise<void> {
  await signOut(auth);
}

const VALID_OUTLET_IDS = new Set<string>(OUTLETS.map((o) => o.id));

function normalizeOutletId(rawId: unknown): OutletId {
  const str = String(rawId || '');
  if (str === 'sh-fcl') return 'sh-the-barn';
  if (VALID_OUTLET_IDS.has(str)) return str as OutletId;
  return 'sh-the-barn';
}

export async function fetchUserOutletConfigs(
  uid: string
): Promise<Partial<Record<OutletId, OutletConfig>>> {
  const path = `users/${uid}/outletConfigs`;
  try {
    const q = query(
      collection(db, path),
      where('ownerId', '==', uid),
      limit(30)
    );
    const snap = await getDocs(q);
    const result: Partial<Record<OutletId, OutletConfig>> = {};
    snap.forEach((docSnap) => {
      const data = docSnap.data();
      const rawId = String(data.outletId || '');
      if (!VALID_OUTLET_IDS.has(rawId)) return;
      const outletId = rawId as OutletId;
      result[outletId] = {
        outletId,
        outletName: String(data.outletName || ''),
        minOutletMp:
          typeof data.minOutletMp === 'number' ? data.minOutletMp : 13,
        divisionQuotas: Array.isArray(data.divisionQuotas)
          ? data.divisionQuotas
          : [],
      };
    });
    return result;
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, path);
  }
}

export async function saveOutletConfigToFirestore(
  uid: string,
  config: OutletConfig
): Promise<void> {
  const path = `users/${uid}/outletConfigs/${config.outletId}`;
  try {
    await setDoc(doc(db, 'users', uid, 'outletConfigs', config.outletId), {
      outletId: config.outletId,
      outletName: config.outletName.slice(0, 80),
      minOutletMp: Math.max(0, Number(config.minOutletMp) || 13),
      divisionQuotas: config.divisionQuotas.slice(0, 30),
      ownerId: uid,
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
  }
}

export async function fetchUserSchedules(
  uid: string
): Promise<Record<string, ScheduleData>> {
  const path = `users/${uid}/schedules`;
  try {
    const q = query(
      collection(db, path),
      where('ownerId', '==', uid),
      limit(200)
    );
    const snap = await getDocs(q);
    const result: Record<string, ScheduleData> = {};
    snap.forEach((docSnap) => {
      const data = docSnap.data();
      const outletId = normalizeOutletId(data.outletId);
      const dateKey = String(data.dateKey || '');
      const scheduleId = makeScheduleId(dateKey, outletId);
      const rawName = String(data.outletName || '');
      const outletName =
        rawName.toUpperCase() === 'JUSTUS SH FCL' ? 'SH THE BARN' : rawName;
      result[scheduleId] = {
        dateKey,
        outletId,
        outlet: outletName,
        dateLabel: String(data.dateLabel || ''),
        offCount: Number(data.offCount) || 0,
        sickCount: Number(data.sickCount) || 0,
        staffDayOff: String(data.staffDayOff || '-'),
        staffSick: String(data.staffSick || '-'),
        divisionDeductions: Array.isArray(data.divisionDeductions)
          ? data.divisionDeductions
          : [],
        notes: String(data.notes || ''),
        shifts: Array.isArray(data.shifts) ? data.shifts : [],
      };
    });
    return result;
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, path);
  }
}

export async function saveDailyScheduleToFirestore(
  uid: string,
  schedule: ScheduleData
): Promise<void> {
  const scheduleId = makeScheduleId(schedule.dateKey, schedule.outletId);
  const path = `users/${uid}/schedules/${scheduleId}`;
  const metrics = computeScheduleMetrics(schedule);
  try {
    await setDoc(doc(db, 'users', uid, 'schedules', scheduleId), {
      scheduleId,
      dateKey: schedule.dateKey,
      dateLabel: (schedule.dateLabel || schedule.dateKey).slice(0, 80),
      outletId: schedule.outletId,
      outletName: (schedule.outlet || 'OUTLET').slice(0, 80),
      offCount: Math.max(0, Number(schedule.offCount) || 0),
      sickCount: Math.max(0, Number(schedule.sickCount) || 0),
      staffDayOff: (schedule.staffDayOff || '-').slice(0, 200),
      staffSick: (schedule.staffSick || '-').slice(0, 200),
      divisionDeductions: (schedule.divisionDeductions || []).slice(0, 30),
      notes: (schedule.notes || '').slice(0, 500),
      shifts: schedule.shifts.slice(0, 15),
      staffInCharge: metrics.staffInCharge,
      casualCount: metrics.casualCount,
      totalMp: metrics.totalMp,
      ownerId: uid,
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
  }
}
