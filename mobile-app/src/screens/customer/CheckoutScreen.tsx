import React, { useMemo, useState } from 'react';
import {
  View, Text, StyleSheet, ScrollView, TouchableOpacity, ActivityIndicator, Alert,
} from 'react-native';
import { SafeAreaView, useSafeAreaInsets } from 'react-native-safe-area-context';
import { useAuth } from '../../hooks/useAuth';
import { useQuery } from '@tanstack/react-query';
import { apiRequest } from '../../lib/queryClient';
import { ShieldCheck, ArrowLeft, Smartphone } from 'lucide-react-native';
import { useTranslation } from '../../contexts/LanguageContext';
// Lazy import to prevent native module crash on startup
let RazorpayCheckout: any = null;
try {
  RazorpayCheckout = require('react-native-razorpay').default;
} catch (e) {
  console.warn('react-native-razorpay not available:', e);
}

export default function CheckoutScreen({ route, navigation }: any) {
  const insets = useSafeAreaInsets();
  const { t, colors, isDark, fontFamily, fontFamilyBold } = useTranslation();
  const styles = useMemo(
    () => createStyles(colors, isDark, fontFamily, fontFamilyBold),
    [colors, isDark, fontFamily, fontFamilyBold],
  );
  const { user } = useAuth();
  const amount = route.params?.amount || 100;
  const description = route.params?.description || 'Milk Delivery Payment';
  const orderId = route.params?.orderId || `ORDER_${Date.now()}`;
  const paymentType = route.params?.paymentType || 'single';
  const groupId = route.params?.groupId || null;
  const unassignAfter = route.params?.unassignAfter || false;
  const [isProcessing, setIsProcessing] = useState(false);

  const { data: groupBill, isLoading: groupLoading } = useQuery<any>({
    queryKey: [`/api/groups/${groupId}/bill`],
    enabled: paymentType === 'consolidated' && !!groupId,
  });

  const { data: customerProfile, isLoading: profileLoading } = useQuery<any>({
    queryKey: ['/api/customers/profile'], enabled: !!user,
  });

  const handleRazorpayPayment = async () => {
    setIsProcessing(true);
    try {
      // Step 1: Create Razorpay order on our server
      const createRes = await apiRequest({
        url: '/api/payments/razorpay/create-order',
        method: 'POST',
        body: { amount, orderId, description, paymentType, groupId },
      });
      const resp: any = await createRes.json();

      const { razorpayOrderId, key } = resp;

      if (!key || !razorpayOrderId) {
        // The server refuses for reasons retrying will not fix - already paid,
        // not your bill - so say which one rather than "try again".
        throw new Error(resp?.message || 'Payment initialization failed. Please try again.');
      }

      // Step 2: Open Razorpay checkout (real SDK)
      const options = {
        description,
        image: 'https://dooodhwala.com/logo.png',
        currency: 'INR',
        key,
        amount: resp?.amount ?? Math.round(amount * 100), // paise; the server's figure comes from the bill
        name: 'DOOODHWALA',
        order_id: razorpayOrderId,
        prefill: {
          email: user?.email || '',
          contact: user?.phone || '',
          name: `${user?.firstName || ''} ${user?.lastName || ''}`.trim() || 'Customer',
        },
        theme: { color: colors.primary },
      };

      const paymentData = await RazorpayCheckout.open(options);

      // Step 3: Verify payment signature on server
      const verifyRes = await apiRequest({
        url: '/api/payments/razorpay/verify',
        method: 'POST',
        body: {
          razorpay_order_id: paymentData.razorpay_order_id,
          razorpay_payment_id: paymentData.razorpay_payment_id,
          razorpay_signature: paymentData.razorpay_signature,
          orderId,   // internal bill ID e.g. BILL_42
          amount,
        },
      });
      const verifyResp: any = await verifyRes.json();

      if (verifyResp?.success) {
        // If this payment was the final settlement before discontinuing,
        // unassign the dairyman (or delete the group) now that the bill is paid.
        if (unassignAfter) {
          try {
            if (groupId) {
              await apiRequest({ url: `/api/groups/${groupId}/discontinue`, method: 'POST' });
            } else {
              await apiRequest({ url: '/api/customers/unassign-yd', method: 'POST' });
            }
          } catch (err) {
            console.warn('Unassign after payment failed:', err);
          }
          Alert.alert('Service Discontinued', `Bill of ₹${amount} paid. You have been unassigned from this dairyman.`, [
            { text: 'OK', onPress: () => navigation.navigate('CustomerHome') },
          ]);
        } else {
          Alert.alert('Payment Successful! 🎉', `₹${amount} paid successfully via Razorpay.`, [
            { text: 'OK', onPress: () => navigation.navigate('CustomerHome') },
          ]);
        }
      } else {
        throw new Error('Payment verification failed. Please contact support.');
      }
    } catch (e: any) {
      // Razorpay SDK throws when user cancels — code 0 or 2
      if (e?.code === 0 || e?.code === 2) {
        Alert.alert('Payment Cancelled', 'You cancelled the payment.');
      } else {
        Alert.alert('Payment Failed', e.message || 'Something went wrong. Please try again.');
      }
    } finally {
      setIsProcessing(false);
    }
  };

  if (profileLoading || (paymentType === 'consolidated' && groupLoading)) {
    return (
      <View style={styles.loaderContainer}>
        <ActivityIndicator size="large" color={colors.primary} />
      </View>
    );
  }

  return (
    <SafeAreaView style={styles.safeArea} edges={['top']}>
      <View style={styles.navBar}>
        <TouchableOpacity onPress={() => navigation.goBack()} hitSlop={10} activeOpacity={0.7}>
          <ArrowLeft size={22} color={colors.foreground} />
        </TouchableOpacity>
        <Text style={styles.navTitle} numberOfLines={1}>{t('payment')}</Text>
        <View style={{ width: 22 }} />
      </View>

      <ScrollView
        style={styles.container}
        contentContainerStyle={styles.scrollContent}
        showsVerticalScrollIndicator={false}
      >
        {/* What you are paying for, and how much. The amount is the largest
            thing on the screen because it is the fact being confirmed. */}
        <View style={styles.amountCard}>
          <Text style={styles.amountLabel} numberOfLines={1}>{t('amountToPay')}</Text>
          <Text
            style={styles.amountValue}
            numberOfLines={1}
            adjustsFontSizeToFit
            minimumFontScale={0.5}
          >
            ₹{amount}
          </Text>
          <Text style={styles.amountDesc} numberOfLines={2}>{description}</Text>
          {paymentType === 'consolidated' && (
            <View style={styles.groupBadge}>
              <Text style={styles.groupBadgeText} numberOfLines={1}>{t('groupBill')}</Text>
            </View>
          )}
        </View>

        {/* One way to pay, so nothing to choose between. The heading states
            what is accepted instead of asking "how will you pay?", which reads
            oddly above a single answer. Razorpay owns the real method
            selection — UPI, card, net banking — on its own sheet. */}
        <Text style={styles.sectionLabel} numberOfLines={1}>{t('payment')}</Text>

        <View style={[styles.option, styles.optionActive]}>
          <View style={[styles.optionIcon, { backgroundColor: isDark ? 'rgba(37,99,235,0.2)' : '#E4EAF3' }]}>
            <Smartphone size={20} color={colors.primary} />
          </View>
          <View style={styles.optionText}>
            <Text style={styles.optionTitle} numberOfLines={1}>{t('payOnline')}</Text>
            <Text style={styles.optionDesc} numberOfLines={2}>{t('payOnlineDesc')}</Text>
          </View>
        </View>
      </ScrollView>

      {/* The action stays pinned so it is reachable without scrolling back —
          and pays for the gesture bar itself, since this screen's SafeAreaView
          claims only the top edge. A Pay button half under the navigation bar
          is the worst place in the app for this to happen. */}
      <View style={[styles.footer, { paddingBottom: 16 + insets.bottom }]}>
        <TouchableOpacity
          style={[styles.payBtn, isProcessing && styles.payBtnBusy]}
          onPress={handleRazorpayPayment}
          disabled={isProcessing}
          activeOpacity={0.85}
        >
          {isProcessing
            ? <ActivityIndicator color="#FFFFFF" />
            : (
              <Text style={styles.payBtnText} numberOfLines={1} adjustsFontSizeToFit minimumFontScale={0.8}>
                {`${t('pay')} ₹${amount}`}
              </Text>
            )}
        </TouchableOpacity>

        <View style={styles.secureRow}>
          <ShieldCheck size={13} color={colors.mutedForeground} />
          <Text style={styles.secureText} numberOfLines={2}>
            {t('securedByRazorpay')}
          </Text>
        </View>
      </View>
    </SafeAreaView>
  );
}

const createStyles = (colors: any, isDark: boolean, fontFamily: string, fontFamilyBold: string) => StyleSheet.create({
  safeArea: { flex: 1, backgroundColor: colors.background },
  loaderContainer: { flex: 1, justifyContent: 'center', alignItems: 'center', backgroundColor: colors.background },
  container: { flex: 1 },
  scrollContent: { padding: 16, paddingBottom: 24 },

  navBar: {
    flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between',
    gap: 12, paddingHorizontal: 16, paddingVertical: 12,
  },
  navTitle: { flex: 1, textAlign: 'center', fontSize: 17, color: colors.foreground, fontFamily: fontFamilyBold, fontWeight: '700' },

  // Amount — the fact being confirmed, so it leads.
  amountCard: {
    alignItems: 'center', backgroundColor: colors.card, borderRadius: 20,
    borderWidth: 1, borderColor: colors.border, padding: 24, marginBottom: 24,
  },
  amountLabel: { fontSize: 13, color: colors.mutedForeground, fontFamily },
  amountValue: {
    fontSize: 44, color: colors.foreground, fontFamily: fontFamilyBold,
    fontWeight: '800', marginTop: 2, marginBottom: 6,
  },
  amountDesc: { fontSize: 14, color: colors.mutedForeground, fontFamily, textAlign: 'center', lineHeight: 20 },
  groupBadge: {
    marginTop: 10, paddingHorizontal: 10, paddingVertical: 4, borderRadius: 999,
    backgroundColor: isDark ? 'rgba(37,99,235,0.2)' : '#E4EAF3',
  },
  groupBadgeText: { fontSize: 11, color: colors.primary, fontFamily: fontFamilyBold, fontWeight: '700' },

  sectionLabel: {
    fontSize: 13, color: colors.mutedForeground, fontFamily: fontFamilyBold,
    fontWeight: '600', marginBottom: 8, marginLeft: 2,
  },

  // Options — text column flexes so a translated description cannot push the
  // radio off the row.
  option: {
    flexDirection: 'row', alignItems: 'center', gap: 14,
    backgroundColor: colors.card, borderRadius: 16,
    borderWidth: 1.5, borderColor: colors.border, padding: 16, marginBottom: 10,
  },
  optionActive: { borderColor: colors.primary },
  optionIcon: { width: 44, height: 44, borderRadius: 12, justifyContent: 'center', alignItems: 'center' },
  optionText: { flex: 1, minWidth: 0 },
  optionTitle: { fontSize: 16, color: colors.foreground, fontFamily: fontFamilyBold, fontWeight: '700' },
  optionDesc: { fontSize: 13, color: colors.mutedForeground, fontFamily, marginTop: 2, lineHeight: 18 },


  footer: {
    paddingHorizontal: 16, paddingTop: 12, paddingBottom: 16,
    borderTopWidth: 1, borderTopColor: colors.border, backgroundColor: colors.card, gap: 10,
  },
  payBtn: {
    height: 54, borderRadius: 14, backgroundColor: colors.primary,
    justifyContent: 'center', alignItems: 'center', paddingHorizontal: 16,
  },
  payBtnBusy: { opacity: 0.7 },
  payBtnText: { fontSize: 17, color: '#FFFFFF', fontFamily: fontFamilyBold, fontWeight: '700' },
  secureRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 6 },
  secureText: { fontSize: 12, color: colors.mutedForeground, fontFamily, textAlign: 'center' },
});
