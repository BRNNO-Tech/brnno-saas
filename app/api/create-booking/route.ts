import { NextRequest, NextResponse } from 'next/server'
import { createClient } from '@supabase/supabase-js'
import { createClient as createServerSupabaseClient } from '@/lib/supabase/server'
import { sendBookingConfirmation } from '@/lib/email'
import { checkTimeSlotAvailability } from '@/lib/actions/schedule'
import { canCreateJob, incrementUsage } from '@/lib/actions/usage'
import { computeTaxOnSubtotal } from '@/lib/invoices/tax'
import { calculateTotals } from '@/lib/utils/booking-utils'
import type { Service } from '@/types'

export async function POST(request: NextRequest) {
  console.log('🔵 CREATE BOOKING API CALLED')
  try {
    const body = await request.json()
    const {
      businessId,
      leadId,
      service,
      customer,
      scheduledDate,
      scheduledTime,
      timezoneOffset, // Timezone offset in minutes from UTC (e.g., -480 for PST)
      notes,
      assetDetails,
      address,
      city,
      state,
      zip,
      source,
      discountCode,
      discountPercent,
      paymentIntentId,
    } = body

    if (!businessId || !service || !customer || !scheduledDate) {
      return NextResponse.json(
        { error: 'Missing required fields' },
        { status: 400 }
      )
    }

    // Use service role client for all DB operations (bypasses RLS). Used for job, client,
    // and lead updates so public booking flow does not depend on anon RLS policies.
    const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL
    const supabaseServiceKey = process.env.SUPABASE_SERVICE_ROLE_KEY

    if (!supabaseUrl || !supabaseServiceKey) {
      console.error('Missing Supabase configuration:', {
        hasUrl: !!supabaseUrl,
        hasServiceKey: !!supabaseServiceKey
      })
      return NextResponse.json(
        { 
          error: 'Server configuration error: Missing SUPABASE_SERVICE_ROLE_KEY environment variable',
          hint: 'Please add SUPABASE_SERVICE_ROLE_KEY to your environment variables'
        },
        { status: 500 }
      )
    }

    const supabase = createClient(supabaseUrl, supabaseServiceKey, {
      auth: {
        autoRefreshToken: false,
        persistSession: false
      }
    })

    // Combine date and time
    // The date and time come from the client in the user's local timezone
    // We have the timezone offset from the client, so we can convert correctly to UTC
    // Parse the date and time components
    const [year, month, day] = scheduledDate.split('-').map(Number)
    const [hours, minutes] = scheduledTime.split(':').map(Number)
    
    // Create date in UTC using the user's local time
    // timezoneOffset is in minutes from UTC (getTimezoneOffset returns positive for behind UTC)
    // For example: PST (UTC-8) has offset 480, EST (UTC-5) has offset 300
    // To convert local time to UTC, we ADD the offset (since offset is positive for behind UTC)
    const offsetMinutes = timezoneOffset || 0
    const dateTime = new Date(Date.UTC(year, month - 1, day, hours, minutes + offsetMinutes, 0))
    
    // Validate the date
    if (isNaN(dateTime.getTime())) {
      throw new Error('Invalid date or time provided')
    }
    
    console.log('[create-booking] Date/time processing:', {
      scheduledDate,
      scheduledTime,
      timezoneOffset,
      constructedUTC: dateTime.toISOString(),
      localString: dateTime.toString()
    })

    // Resolve authenticated user if present (for linking client.user_id when customer books while logged in)
    let authUserId: string | null = null
    try {
      const serverSupabase = await createServerSupabaseClient()
      const { data: { user } } = await serverSupabase.auth.getUser()
      authUserId = user?.id ?? null
    } catch {
      // Ignore; booking can proceed without linked user
    }

    // 1. Find or create client (normalize email so "My Bookings" lookup matches)
    const customerEmailRaw = (customer.email || '').trim()
    const customerEmailNormalized = customerEmailRaw.toLowerCase()
    if (!customerEmailRaw) {
      return NextResponse.json({ error: 'Customer email is required' }, { status: 400 })
    }

    let clientId: string
    let existingClient: { id: string } | null = null

    // 1) Try to find client by email (only if email is provided)
    if (customerEmailNormalized) {
      const { data: clientByEmail } = await supabase
        .from('clients')
        .select('id')
        .eq('business_id', businessId)
        .ilike('email', customerEmailNormalized)
        .limit(1)
        .maybeSingle()
      existingClient = clientByEmail ?? null
    }

    // 2) If no email or no match by email, try by phone (if phone is provided)
    if (!existingClient && customer.phone) {
      const phoneDigits = (s: string) => (s || '').replace(/\D/g, '')
      const customerPhoneDigits = phoneDigits(customer.phone)
      if (customerPhoneDigits.length >= 10) {
        const { data: clientsWithPhone } = await supabase
          .from('clients')
          .select('id, phone')
          .eq('business_id', businessId)
          .not('phone', 'is', null)
        const match = (clientsWithPhone || []).find(
          (c) => c.phone && phoneDigits(c.phone) === customerPhoneDigits
        )
        if (match) existingClient = { id: match.id }
      }
    }

    if (existingClient) {
      clientId = existingClient.id

      // Update client info and normalize email so "My Bookings" lookup always matches
      await supabase
        .from('clients')
        .update({
          name: customer.name,
          phone: customer.phone || null,
          email: customerEmailNormalized,
          ...(authUserId != null && { user_id: authUserId }),
        })
        .eq('id', clientId)
    } else {
      // 3) No match: create new client (store normalized email so "My Bookings" RPC lookup matches)
      const { data: newClient, error: clientError } = await supabase
        .from('clients')
        .insert({
          business_id: businessId,
          name: customer.name,
          email: customerEmailNormalized,
          phone: customer.phone || null,
          ...(authUserId != null && { user_id: authUserId }),
        })
        .select()
        .single()

      if (clientError || !newClient) {
        throw new Error('Failed to create client')
      }

      clientId = newClient.id
    }

    // 2. Resolve lead: prefer session leadId, otherwise match by email/phone for this business
    let resolvedLeadId: string | null = null

    if (leadId) {
      const { data: sessionLead } = await supabase
        .from('leads')
        .select('id')
        .eq('id', leadId)
        .eq('business_id', businessId)
        .maybeSingle()

      if (sessionLead) {
        resolvedLeadId = sessionLead.id
      } else {
        console.warn('[create-booking] body.leadId not found for business:', leadId)
      }
    } else {
      let fallbackQuery = supabase
        .from('leads')
        .select('id')
        .eq('business_id', businessId)
        .not('status', 'in', '(booked,converted,lost)')
        .order('created_at', { ascending: false })
        .limit(1)

      if (customerEmailNormalized && customer.phone) {
        fallbackQuery = fallbackQuery.or(
          `email.ilike."${customerEmailNormalized}",phone.eq."${customer.phone}"`
        )
      } else if (customerEmailNormalized) {
        fallbackQuery = fallbackQuery.ilike('email', customerEmailNormalized)
      } else if (customer.phone) {
        fallbackQuery = fallbackQuery.eq('phone', customer.phone)
      }

      const { data: existingLead } =
        customerEmailNormalized || customer.phone
          ? await fallbackQuery.maybeSingle()
          : { data: null }

      if (existingLead) {
        resolvedLeadId = existingLead.id
      } else {
        console.warn('No lead found for email/phone:', customerEmailNormalized, customer.phone)
        const { data: newLead } = await supabase
          .from('leads')
          .insert({
            business_id: businessId,
            name: customer.name,
            email: customerEmailNormalized,
            phone: customer.phone || null,
            status: 'booked',
          })
          .select('id')
          .single()

        if (newLead) {
          resolvedLeadId = newLead.id
          try {
            const { checkAndEnrollSequences } = await import('@/lib/actions/sequences')
            await checkAndEnrollSequences(newLead.id, 'booking_abandoned', undefined, { businessId, supabase })
          } catch (e) {
            console.error('Error enrolling new lead in sequences:', e)
          }
          try {
            const { checkAndEnrollSequences } = await import('@/lib/actions/sequences')
            await checkAndEnrollSequences(newLead.id, 'new_lead', undefined, { businessId, supabase })
          } catch (e) {
            console.error('Error enrolling lead in new_lead sequences:', e)
          }
        }
      }
    }

    const { data: businessRow } = await supabase
      .from('businesses')
      .select('billing_plan, tax_rate, condition_config')
      .eq('id', businessId)
      .single()

    const { data: serviceRow } = await supabase
      .from('services')
      .select('*')
      .eq('id', service.id)
      .eq('business_id', businessId)
      .maybeSingle()

    const vehicleColor = assetDetails?.color ?? body.vehicleColor ?? null
    const serviceForCalculation = {
      ...(serviceRow || service),
      base_price: serviceRow?.base_price ?? serviceRow?.price ?? service.base_price ?? service.price ?? 0,
      is_active: serviceRow?.is_active ?? service.is_active ?? true,
      created_at: serviceRow?.created_at ?? service.created_at ?? new Date().toISOString(),
      updated_at: serviceRow?.updated_at ?? service.updated_at ?? new Date().toISOString(),
      is_popular: serviceRow?.is_popular ?? service.is_popular ?? false,
    } as Service
    const serverTotals = calculateTotals(
      serviceForCalculation,
      body.vehicleSize || body.vehicleType || null,
      body.addons || [],
      body.condition || null,
      (businessRow?.condition_config as any) || null,
      vehicleColor
    )
    const serverTotalPrice = serverTotals.price || service.price

    // 3. Apply discount if discount code was used (calculate finalPrice before creating job)
    let finalPrice = serverTotalPrice
    if (discountCode && discountPercent) {
      const discountAmount = (serverTotalPrice * discountPercent) / 100
      finalPrice = Math.max(0, serverTotalPrice - discountAmount)
      
      // Increment discount code usage count
      if (discountCode) {
        try {
          const { error: rpcError } = await supabase.rpc('increment_discount_code_usage', {
            p_business_id: businessId,
            p_code: discountCode.toUpperCase()
          })
          
          if (rpcError) {
            throw rpcError
          }
        } catch (error) {
          // Fallback if RPC doesn't exist - use direct update
          const { data: codeData } = await supabase
            .from('discount_codes')
            .select('usage_count')
            .eq('business_id', businessId)
            .eq('code', discountCode.toUpperCase())
            .single()
          
          if (codeData) {
            await supabase
              .from('discount_codes')
              .update({ usage_count: (codeData.usage_count || 0) + 1 })
              .eq('business_id', businessId)
              .eq('code', discountCode.toUpperCase())
          }
        }
      }
    }

    // Check job limit (free plan: 50/month)
    const billingPlan = businessRow?.billing_plan ?? 'free'
    const jobCheck = await canCreateJob(businessId, billingPlan, supabase)
    if (!jobCheck.allowed) {
      return NextResponse.json(
        { error: jobCheck.reason ?? 'Job limit reached' },
        { status: 403 }
      )
    }

    // 4. Create job
    console.log('[create-booking] Creating job for business:', businessId)
    // Use the calculated duration from booking form (includes add-ons)
    // The booking form already calculates: base duration + add-on durations
    const calculatedDuration = service.duration_minutes || 60

    // Server-side availability check — prevent race conditions
    if (scheduledDate && scheduledTime) {
      const slotAvailable = await checkTimeSlotAvailability(
        businessId,
        scheduledDate,
        scheduledTime,
        calculatedDuration,
        undefined,
        customer?.email,
        customer?.phone,
        timezoneOffset
      )
      if (!slotAvailable) {
        return NextResponse.json(
          {
            error: 'SLOT_UNAVAILABLE',
            message:
              'That time slot is no longer available. Please go back and choose another time.',
          },
          { status: 409 }
        )
      }
    }

    const jobData: any = {
      business_id: businessId,
      client_id: clientId,
      lead_id: resolvedLeadId,
      title: service.name,
      description: notes || null,
      service_type: service.name,
      scheduled_date: dateTime.toISOString(),
      estimated_duration: calculatedDuration, // This includes add-ons from booking form calculation
      estimated_cost: finalPrice, // This includes add-ons and discount from booking form calculation
      status: 'scheduled',
      priority: 'medium',
      client_notes: notes || null,
      asset_details: assetDetails || null,
      addons: body.addons || [], // Store add-ons array in job record
      vehicle_condition: body.conditionLabel || body.condition || null, // e.g. "Moderately dirty" for detailer
      address: address || null,
      city: city || null,
      state: state || null,
      zip: zip || null,
      ...(paymentIntentId ? { stripe_payment_intent_id: paymentIntentId, payment_captured: false } : {}),
    }

    const { data: job, error: jobError } = await supabase
      .from('jobs')
      .insert(jobData)
      .select()
      .single()

    if (jobError) {
      console.error('[create-booking] Job creation error:', jobError)
      throw new Error(`Failed to create job: ${jobError.message}`)
    }
    
    if (!job) {
      console.error('[create-booking] Job creation returned no data')
      throw new Error('Failed to create job: No data returned')
    }
    
    console.log('[create-booking] Job created successfully:', job.id)

    await incrementUsage(businessId, 'jobs', 1, supabase)

    console.log('🟢 REACHED SAVE SECTION')
    // Right before the "Save vehicle" section
    console.log('=== SAVE DEBUG ===')
    console.log('body.saveVehicle:', body.saveVehicle)
    console.log('body.saveAddress:', body.saveAddress)
    console.log('body.userId:', body.userId)
    console.log('businessId:', businessId)
    console.log('assetDetails:', body.assetDetails)
    console.log('address data:', { address: body.address, city: body.city, state: body.state, zip: body.zip })

    // Save vehicle if requested (logged-in user)
    if (body.saveVehicle && body.userId) {
      const yearNum = body.assetDetails?.year != null ? parseInt(String(body.assetDetails.year), 10) : null
      if (!Number.isNaN(yearNum)) {
        await supabase
          .from('customer_vehicles')
          .insert({
            user_id: body.userId,
            business_id: businessId,
            vehicle_type: body.vehicleType ?? null,
            color: body.vehicleColor ?? null,
            make: body.assetDetails?.make ?? null,
            model: body.assetDetails?.model ?? null,
            year: yearNum,
          })
      }
    }

    // Save address if requested (logged-in user)
    if (body.saveAddress && body.userId) {
      await supabase
        .from('customer_addresses')
        .insert({
          user_id: body.userId,
          business_id: businessId,
          address_line1: address || null,
          city: city || null,
          state: state || null,
          zip: zip || null,
        })
    }

    // 5. Create invoice (marked as paid if real payment, unpaid if mock)
    const mockMode = process.env.NEXT_PUBLIC_MOCK_PAYMENTS === 'true'

    const bookingTax = computeTaxOnSubtotal(finalPrice, businessRow?.tax_rate)

    const { data: invoice, error: invoiceError } = await supabase
      .from('invoices')
      .insert({
        business_id: businessId,
        job_id: job.id,
        client_id: clientId,
        total: bookingTax.total,
        tax_rate: bookingTax.tax_rate,
        tax_amount: bookingTax.tax_amount,
        paid_amount: mockMode || paymentIntentId ? 0 : finalPrice,
        status: mockMode || paymentIntentId ? 'unpaid' : 'paid',
        discount_code: discountCode || null,
        discount_amount: discountCode && discountPercent ? (serverTotalPrice * discountPercent) / 100 : null,
      })
      .select()
      .single()

    if (invoiceError) {
      console.error('Error creating invoice:', invoiceError)
      // Don't fail the booking if invoice creation fails
    } else if (invoice) {
      // Create invoice item
      await supabase
        .from('invoice_items')
        .insert({
          invoice_id: invoice.id,
          service_id: service.id,
          name: service.name,
          description: service.description || null,
          price: serverTotalPrice, // Store the server-calculated pre-discount price
          quantity: 1,
        })

      // If paid, record payment
      if (!mockMode && !paymentIntentId) {
        await supabase
          .from('payments')
          .insert({
            business_id: businessId,
            invoice_id: invoice.id,
            amount: finalPrice,
            payment_method: 'stripe',
            reference_number: 'online_booking',
          })
      }
    }

    // 5. Update existing lead or create new one if booking completes
    const leadBookedPayload = {
      status: 'booked',
      job_id: job.id,
      name: customer.name,
      email: customerEmailRaw,
      phone: customer.phone || null,
      ...(source ? { source } : {}),
      estimated_value: finalPrice,
      interested_in_service_id: service.id ?? null,
      interested_in_service_name: service.name,
      notes: notes || null,
      booking_progress: 100,
      abandoned_at_step: null,
      converted_to_client_id: clientId,
      converted_at: new Date().toISOString(),
      address: address || null,
      city: city || null,
      state: state || null,
      zip: zip || null,
      asset_details: assetDetails || null,
      vehicle_condition: body.conditionLabel || body.condition || null,
    }

    // Always mark booked / sync photos against the same ID used for jobs.lead_id
    let leadIdFinal: string | null = resolvedLeadId

    const updateLeadWithRetry = async (targetLeadId: string) => {
      const { data: updated, error: err } = await supabase
        .from('leads')
        .update(leadBookedPayload)
        .eq('id', targetLeadId)
        .eq('business_id', businessId)
        .select()
        .single()
      if (err) {
        const retry = await supabase
          .from('leads')
          .update(leadBookedPayload)
          .eq('id', targetLeadId)
          .eq('business_id', businessId)
          .select()
          .single()
        if (retry.error) {
          const err = retry.error
          console.error('create_booking_lead_update_failed', JSON.stringify({
            event: 'create_booking_lead_update_failed',
            leadId: targetLeadId,
            code: err.code,
            message: err.message,
            details: err.details,
            hint: err.hint,
          }))
          console.error('create_booking_lead_update_failed full error object:', err)
          return { data: null, error: retry.error }
        }
        return retry
      }
      return { data: updated, error: null }
    }

    try {
      if (resolvedLeadId) {
        const { data: updatedLead, error: updateError } = await updateLeadWithRetry(resolvedLeadId)
        if (updateError) {
          leadIdFinal = resolvedLeadId
        } else {
          leadIdFinal = updatedLead?.id || resolvedLeadId
        }
      }

      // Only when no session leadId was provided and resolution found nothing:
      // try email/phone match or create a booking lead. Never pick a different lead
      // when body.leadId was supplied.
      if (!leadIdFinal && !leadId) {
        if (customerEmailNormalized || customer.phone) {
          let existingQuery = supabase
            .from('leads')
            .select('id')
            .eq('business_id', businessId)
            .not('status', 'in', '(booked,converted,lost)')
            .order('created_at', { ascending: false })
            .limit(1)

          if (customerEmailNormalized && customer.phone) {
            existingQuery = existingQuery.or(
              `email.ilike."${customerEmailNormalized}",phone.eq."${customer.phone}"`
            )
          } else if (customerEmailNormalized) {
            existingQuery = existingQuery.ilike('email', customerEmailNormalized)
          } else if (customer.phone) {
            existingQuery = existingQuery.eq('phone', customer.phone)
          }

          const { data: existingLead } = await existingQuery.maybeSingle()

          if (existingLead?.id) {
            const { data: updatedLead, error: updateExistingError } = await supabase
              .from('leads')
              .update(leadBookedPayload)
              .eq('id', existingLead.id)
              .eq('business_id', businessId)
              .select()
              .single()

            if (!updateExistingError) {
              leadIdFinal = updatedLead?.id || existingLead.id
            }
          }
        }

        // Only create a new lead if we still don't have one
        if (!leadIdFinal) {
          const { data: bookingLead, error: leadError } = await supabase
            .from('leads')
            .insert({
              business_id: businessId,
              name: customer.name,
              email: customerEmailRaw,
              phone: customer.phone || null,
              status: 'booked',
              source: source ?? 'booking',
              job_id: job.id,
              estimated_value: finalPrice,
              interested_in_service_id: service.id ?? null,
              interested_in_service_name: service.name,
              notes: notes || null,
              booking_progress: 100,
              converted_to_client_id: clientId,
              converted_at: new Date().toISOString(),
              address: address || null,
              city: city || null,
              state: state || null,
              zip: zip || null,
              asset_details: assetDetails || null,
              vehicle_condition: body.conditionLabel || body.condition || null,
            })
            .select()
            .single()

          if (leadError) {
            console.error('Error creating booking lead:', leadError)
            // Don't fail the booking if lead creation fails - this is silent
          } else {
            leadIdFinal = bookingLead?.id || null
            if (bookingLead?.id) {
              try {
                const { checkAndEnrollSequences } = await import('@/lib/actions/sequences')
                await checkAndEnrollSequences(bookingLead.id, 'booking_abandoned', undefined, { businessId, supabase })
              } catch (e) {
                console.error('Error enrolling booking lead in sequences:', e)
              }
              try {
                const { checkAndEnrollSequences } = await import('@/lib/actions/sequences')
                await checkAndEnrollSequences(bookingLead.id, 'new_lead', undefined, { businessId, supabase })
              } catch (e) {
                console.error('Error enrolling lead in new_lead sequences:', e)
              }
            }
          }
        }
      }

      // Auto-link booking photos to the job if we have a lead_id
      if (leadIdFinal) {
        await supabase
          .from('booking_photos')
          .update({ job_id: job.id })
          .eq('lead_id', leadIdFinal)
          .is('job_id', null)
      }
    } catch (error) {
      console.error('Error in booking lead creation/update:', error)
      // Silent failure - booking still succeeds
    }

    if (leadIdFinal) {
      console.log('[create-booking] Lead updated to booked', leadIdFinal)
    }

    // Defensive sync: ensure lead is marked booked when job has lead_id (e.g. if earlier update failed)
    const jobLeadId = (job as { lead_id?: string }).lead_id
    if (jobLeadId) {
      const { error: syncError } = await supabase
        .from('leads')
        .update({
          status: 'booked',
          job_id: job.id,
          converted_to_client_id: clientId,
          converted_at: new Date().toISOString(),
        })
        .eq('id', jobLeadId)
      if (syncError) {
        console.error('Defensive lead sync failed:', syncError)
      }
    }

    // 5. Send confirmation emails and SMS
    // We need to fetch business details for the notifications
    const { data: business } = await supabase
      .from('businesses')
      .select('name, email, phone')
      .eq('id', businessId)
      .single()

    console.log('[create-booking] Email sending check:', {
      hasBusiness: !!business,
      businessEmail: business?.email || 'MISSING',
      customerEmail: customerEmailRaw || 'MISSING',
      hasResendKey: !!process.env.RESEND_API_KEY,
      resendFromEmail: process.env.RESEND_FROM_EMAIL || 'not set'
    })

    // Prepare bookingData for both email and SMS (needed outside conditional blocks)
    const bookingData = business ? {
      business: {
        name: business.name,
        email: business.email,
        phone: business.phone
      },
      service: {
        name: service.name,
        price: body.totalPrice || service.price || 0,
        duration_minutes: service.duration_minutes || service.base_duration || service.estimated_duration || 60
      },
      customer: {
        name: customer.name,
        email: customerEmailRaw,
        phone: customer.phone
      },
      scheduledDate,
      scheduledTime,
      address: address || null,
      city: city || null,
      state: state || null,
      zip: zip || null,
      assetDetails: assetDetails || null,
      notes: notes || null
    } : null

    if (business && bookingData) {
      // Check if business email exists
      if (!business.email) {
        console.error('❌ Business email is missing. Cannot send booking confirmation emails.')
        console.error('Business ID:', businessId, 'Business Name:', business.name)
      } else if (!customerEmailRaw) {
        console.error('❌ Customer email is missing. Cannot send booking confirmation emails.')
        console.error('Customer Name:', customer.name)
      } else if (!process.env.RESEND_API_KEY) {
        console.error('❌ RESEND_API_KEY is not configured. Cannot send booking confirmation emails.')
        console.error('Please add RESEND_API_KEY to your .env.local file')
      } else {
        // Send email confirmation (existing)
        try {
          await sendBookingConfirmation(bookingData)
          console.log('✅ Booking confirmation email sent successfully')
          console.log('  - Customer email:', customerEmailRaw)
          console.log('  - Business email:', business.email)
        } catch (emailError: any) {
          console.error('❌ Failed to send booking confirmation email:', emailError)
          console.error('  - Error message:', emailError?.message)
          console.error('  - Customer email:', customerEmailRaw)
          console.error('  - Business email:', business.email)
          console.error('  - RESEND_API_KEY configured:', !!process.env.RESEND_API_KEY)
          
          // Check if it's a domain verification error
          if (emailError?.message?.includes('verify a domain')) {
            console.error('  - ⚠️ RESEND DOMAIN VERIFICATION REQUIRED:')
            console.error('     You need to verify a domain in Resend and set RESEND_FROM_EMAIL to use that domain.')
            console.error('     Example: RESEND_FROM_EMAIL=noreply@yourdomain.com')
            console.error('     Visit: https://resend.com/domains to verify a domain')
          }
          // Don't fail the booking if email fails
        }
      }

      // Send SMS confirmation (new) - only if customer has phone
      // Note: SMS consent is required in the booking form, so we can safely send
      // The booking form requires SMS consent to proceed, so consent is implied
      if (customer.phone && bookingData) {
        try {
          const { sendBookingConfirmationSMS } = await import('@/lib/email')
          // Check if we can get SMS consent from the lead record (if it exists)
          let smsConsent = true // Default to true since form requires consent
          if (leadIdFinal) {
            try {
              const { data: lead } = await supabase
                .from('leads')
                .select('sms_consent')
                .eq('id', leadIdFinal)
                .single()
              if (lead && lead.sms_consent !== undefined) {
                smsConsent = lead.sms_consent
              }
            } catch (error) {
              // If we can't check, default to true (form requires consent)
              console.log('Could not verify SMS consent from lead, defaulting to true')
            }
          }
          await sendBookingConfirmationSMS(bookingData, smsConsent)
        } catch (smsError) {
          console.error('❌ Failed to send booking confirmation SMS:', smsError)
          // Don't fail the booking if SMS fails
        }
      }
    }

    return NextResponse.json({
      success: true,
      jobId: job.id,
      invoiceId: invoice?.id,
      leadId: leadIdFinal,
    })
  } catch (error: any) {
    console.error('Error creating booking:', error)
    return NextResponse.json(
      { error: error.message || 'Failed to create booking' },
      { status: 500 }
    )
  }
}
