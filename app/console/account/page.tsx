"use client"
import { PageHeader } from "../ui.tsx"
import { AccountHome } from "./home.tsx"

export default function AccountPage() {
	return (
		<>
			<PageHeader eyebrow="just you" title="My account" description="Your balance, your keys and what they have been used for." />
			<AccountHome withPassword />
		</>
	)
}
