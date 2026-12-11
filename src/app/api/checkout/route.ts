import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { checkoutSchema } from "@/lib/validators/checkout";
import { getSessionUser } from "@/lib/auth";
import { resolveDiscount, markDiscountUsed } from "@/lib/discounts";
import { createTransfermitPayment } from "@/lib/transfermit";
import { toTransfermitPhone } from "@/lib/phone";
import { isIPv4 } from "net";

const cut = (v: string | undefined | null, max: number) => (v ? v.trim().slice(0, max) : undefined);

export async function POST(request: NextRequest) {
  try {
    const user = await getSessionUser();

    const body = await request.json();
    const validated = checkoutSchema.parse(body);
    const { items, locale = "en", paymentMethod = "transfermit" } = body;

    if (!items || items.length === 0) {
      return NextResponse.json({ error: "Cart is empty" }, { status: 400 });
    }

    if (!validated.contact.email) {
      return NextResponse.json({ error: "Email is required" }, { status: 400 });
    }

    // Transfermit requires customer.phone for DEPOSIT ("44 7463590620" format).
    const transfermitPhone = toTransfermitPhone(validated.contact.phone, validated.shipping.country);
    if (!transfermitPhone) {
      return NextResponse.json(
        { error: "Please enter a valid phone number including the country code (e.g. +44 7700 900123)." },
        { status: 400 }
      );
    }

    const productIds = items.map((item: { productId: string }) => item.productId);
    const products = await prisma.product.findMany({
      where: { id: { in: productIds } },
    });

    const productMap = new Map(products.map((p) => [p.id, p]));

    let subtotal = 0;
    const orderItems = items.map((item: { productId: string; quantity: number; variantName?: string }) => {
      const product = productMap.get(item.productId);
      if (!product) throw new Error(`Product ${item.productId} not found`);

      const itemTotal = Number(product.price) * item.quantity;
      subtotal += itemTotal;

      return {
        productId: product.id,
        productName: product.name,
        productSku: product.sku,
        variantName: item.variantName || null,
        quantity: item.quantity,
        price: product.price,
        total: itemTotal,
      };
    });

    const discount = await resolveDiscount({
      userId: user?.id ?? null,
      email: validated.contact.email,
      code: validated.discountCode ?? null,
    });

    const discountAmount = discount ? +(subtotal * (discount.percent / 100)).toFixed(2) : 0;
    const discountedSubtotal = subtotal - discountAmount;

    const taxAmount = 0;
    const shippingCost = discountedSubtotal >= 100 ? 0 : 5.99;
    const total = +(discountedSubtotal + shippingCost).toFixed(2);

    const order = await prisma.order.create({
      data: {
        userId: user?.id || null,
        customerName: `${validated.shipping.firstName} ${validated.shipping.lastName}`,
        customerEmail: validated.contact.email,
        customerPhone: validated.contact.phone,
        shippingAddress: validated.shipping,
        shippingMethod: validated.shippingMethod,
        shippingCost,
        subtotal,
        taxAmount,
        discountAmount,
        discountCode: discount?.code ?? null,
        discountPercent: discount?.percent ?? null,
        total,
        paymentMethod: paymentMethod,
        items: { create: orderItems },
      },
      include: { items: true },
    });

    if (discount) {
      await markDiscountUsed(discount, user?.id ?? null);
    }

    for (const item of items) {
      await prisma.product.update({
        where: { id: item.productId },
        data: { quantity: { decrement: item.quantity } },
      });
    }

    // Determine client IP and dynamic site URL (useful for local testing with ngrok)
    // Transfermit's customer.ip is IPv4-only (max 15 chars); IPv6 shoppers would fail validation, so omit it then.
    const clientIp = (
      request.headers.get("x-vercel-forwarded-for") ||
      request.headers.get("x-real-ip") ||
      request.headers.get("x-forwarded-for") ||
      ""
    ).split(",")[0].trim();
    const ip = isIPv4(clientIp) ? clientIp : undefined;
    const host = request.headers.get("host");
    const proto = request.headers.get("x-forwarded-proto") || "http";
    const siteUrl = host ? `${proto}://${host}` : (process.env.NEXT_PUBLIC_SITE_URL || "https://electreia.co.uk");

    const transfermitMethod = paymentMethod === "transfermit" ? ("BASIC_CARD" as const) : ("APPLEPAYTOKEN" as const);

    // Call Transfermit API to create payment
    let paymentResponse;
    try {
      paymentResponse = await createTransfermitPayment({
        paymentType: "DEPOSIT",
        paymentMethod: transfermitMethod,
        amount: total,
        currency: "EUR",
        description: `Order ${order.orderNumber} payment`,
        referenceId: order.id,
        customer: {
          referenceId: order.id,
          firstName: cut(validated.shipping.firstName, 128)!,
          lastName: cut(validated.shipping.lastName, 128)!,
          email: validated.contact.email,
          phone: transfermitPhone,
          ...(ip ? { ip } : {}),
          locale: String(locale).slice(0, 2),
        },
        billingAddress: {
          addressLine1: cut(validated.shipping.address1, 128)!,
          addressLine2: cut(validated.shipping.address2, 128),
          city: cut(validated.shipping.city, 50)!,
          countryCode: validated.shipping.country.toUpperCase(),
          postalCode: cut(validated.shipping.postalCode, 20)!,
          state: cut(validated.shipping.province, 40),
        },
        returnUrl: `${siteUrl}/${locale}/order/confirmed?orderId=${order.id}`,
        webhookUrl: `${siteUrl}/api/webhooks/transfermit`,
      }, paymentMethod);
    } catch (paymentError) {
      console.error("Transfermit payment creation failed, rolling back order:", paymentError);
      
      // Rollback order
      await prisma.order.delete({ where: { id: order.id } });
      
      // Put back stock
      for (const item of items) {
        await prisma.product.update({
          where: { id: item.productId },
          data: { quantity: { increment: item.quantity } },
        });
      }

      return NextResponse.json(
        { error: "Payment gateway integration error. Please try again." },
        { status: 502 }
      );
    }

    const redirectUrl = paymentResponse.result?.redirectUrl;
    const paymentId = paymentResponse.result?.id;

    // Update order with payment ID
    const updatedOrder = await prisma.order.update({
      where: { id: order.id },
      data: {
        paymentId: paymentId || null,
      },
      include: { items: true },
    });

    return NextResponse.json({ order: updatedOrder, redirectUrl }, { status: 201 });
  } catch (error) {
    console.error("Error creating order:", error);
    return NextResponse.json({ error: "Failed to create order" }, { status: 500 });
  }
}

